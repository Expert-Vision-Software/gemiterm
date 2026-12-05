import { describe, test, expect, mock } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { CookieValidator, isRoutableTo, findRoutableCookieValue } from "../../src/auth/cookie-validation.ts";
import { OSID_COOKIE_NAME, OSID_REQUIRED_DOMAIN, PSIDTS_COOKIE_NAME, PSID_COOKIE_NAME, SID_COOKIE_NAME } from "../../src/auth/auth-constants.ts";
import { SessionValidationError } from "../../src/core/errors.ts";

function cookie(overrides: Partial<Cookie> & { name: string }): Cookie {
  return {
    value: "v",
    domain: ".google.com",
    path: "/",
    expires: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    ...overrides,
  };
}

/**
 * Tier-1-complete jar under the post-2026-11-20 policy: PSID + SID + host-only
 * OSID @ gemini.google.com. No PSIDTS row — the OSID anchor keeps the
 * secondary binding live, which waives PSIDTS (spec #38 ablation row 2).
 */
function tier1Complete(): Cookie[] {
  return [
    cookie({ name: PSID_COOKIE_NAME }),
    cookie({ name: SID_COOKIE_NAME }),
    cookie({ name: OSID_COOKIE_NAME, domain: OSID_REQUIRED_DOMAIN }),
  ];
}

function fullJar(): Cookie[] {
  return [
    ...tier1Complete(),
    cookie({ name: PSIDTS_COOKIE_NAME }),
    ...["HSID", "SSID", "APISID", "SAPISID", "SIDCC", "NID"].map((name) => cookie({ name })),
  ];
}

/**
 * Tier-1 names all present, but every binding row (OSID + APISID/SAPISID/LSID)
 * carries a past expiry: the binding is NOT live, so PSIDTS is required.
 * Identity rows stay far-future so binding expiry is the only failure cause.
 */
function expiredBindingTier1(): Cookie[] {
  const past = Math.floor(Date.now() / 1000) - 3600;
  return [
    cookie({ name: PSID_COOKIE_NAME }),
    cookie({ name: SID_COOKIE_NAME }),
    cookie({ name: OSID_COOKIE_NAME, domain: OSID_REQUIRED_DOMAIN, expires: past }),
    cookie({ name: "APISID", expires: past }),
    cookie({ name: "SAPISID", expires: past }),
    cookie({ name: "LSID", expires: past }),
  ];
}

/**
 * Minimal tier-1-valid jar: PSID + SID + host-only OSID + PSIDTS. SID is the
 * ONLY companion name present — the tier-2 companion warn cannot fire on any
 * jar that passes tier 1 (spec #38: SID joined tier 1).
 */
function minimalValidJar(): Cookie[] {
  return [
    cookie({ name: PSID_COOKIE_NAME }),
    cookie({ name: SID_COOKIE_NAME }),
    cookie({ name: OSID_COOKIE_NAME, domain: OSID_REQUIRED_DOMAIN }),
    cookie({ name: PSIDTS_COOKIE_NAME }),
  ];
}

function makeLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

describe("isRoutableTo", () => {
  const target = "https://gemini.google.com/app";

  test("parent domain with root path is routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: ".google.com", path: "/" }), target)).toBe(true);
  });

  test("host-only domain is routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: "gemini.google.com", path: "/" }), target)).toBe(true);
  });

  test("subdomain scope is routable to parent host", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: ".google.com", path: "/app" }), target)).toBe(true);
  });

  test("wrong domain scope is not routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: ".youtube.com", path: "/" }), target)).toBe(false);
  });

  test("sibling domain is not routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: "gemini.google.co.uk", path: "/" }), target)).toBe(false);
  });

  test("non-matching path is not routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: ".google.com", path: "/accounts" }), target)).toBe(false);
  });

  test("expired cookie is not routable", () => {
    expect(
      isRoutableTo(
        cookie({ name: "X", domain: ".google.com", path: "/", expires: Math.floor(Date.now() / 1000) - 10 }),
        target,
      ),
    ).toBe(true === false);
  });

  test("session cookie (expires -1) is routable", () => {
    expect(isRoutableTo(cookie({ name: "X", domain: ".google.com", path: "/", expires: -1 }), target)).toBe(true);
  });
});

describe("findRoutableCookieValue", () => {
  const target = "https://gemini.google.com/app";

  test("prefers the cookie routable to the target over an earlier same-name sibling", () => {
    const jar = [
      cookie({ name: "__Secure-1PSID", domain: ".youtube.com", value: "yt-psid" }),
      cookie({ name: "__Secure-1PSID", domain: ".google.com", value: "g-psid" }),
    ];
    expect(findRoutableCookieValue(jar, "__Secure-1PSID", target)).toBe("g-psid");
  });

  test("prefers the routable cookie even when it appears later in the jar", () => {
    const jar = [
      cookie({ name: "__Secure-1PSIDTS", domain: ".youtube.com", value: "yt-ts" }),
      cookie({ name: "__Secure-1PSIDTS", domain: ".google.com", value: "g-ts" }),
    ];
    expect(findRoutableCookieValue(jar, "__Secure-1PSIDTS", target)).toBe("g-ts");
  });

  test("falls back to the first name match when none is routable", () => {
    const jar = [cookie({ name: "X", domain: ".youtube.com", value: "yt" })];
    expect(findRoutableCookieValue(jar, "X", target)).toBe("yt");
  });

  test("returns null when the name is absent", () => {
    expect(findRoutableCookieValue([], "__Secure-1PSID", target)).toBeNull();
  });
});

describe("CookieValidator tier 1", () => {
  test("passes a full routable jar", () => {
    const logger = makeLogger();
    const validator = new CookieValidator({ logger });
    expect(() => validator.validate(fullJar())).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("passes a tier-1-complete jar with no PSIDTS row (live OSID binding waives it)", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    expect(() => validator.validate(tier1Complete())).not.toThrow();
  });

  test("passes when the OSID anchor is expired but the APISID+SAPISID+LSID triple is live", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = [
      cookie({ name: PSID_COOKIE_NAME }),
      cookie({ name: SID_COOKIE_NAME }),
      cookie({ name: OSID_COOKIE_NAME, domain: OSID_REQUIRED_DOMAIN, expires: past }),
      cookie({ name: "APISID" }),
      cookie({ name: "SAPISID" }),
      cookie({ name: "LSID", domain: "accounts.google.com" }),
    ];
    expect(() => validator.validate(jar)).not.toThrow();
  });

  test("raises on missing PSID", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    expect(() => validator.validate([cookie({ name: PSIDTS_COOKIE_NAME })])).toThrow(SessionValidationError);
  });

  test("raises on missing SID (new explicit tier-1 raise)", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = fullJar().filter((c) => c.name !== SID_COOKIE_NAME);
    expect(() => validator.validate(jar)).toThrow(
      new SessionValidationError(`Missing required cookie SID. Run 'gemiterm auth' to authenticate.`),
    );
  });

  test("raises on missing OSID, naming the cookie, the required domain, and the remedy", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = fullJar().filter((c) => c.name !== OSID_COOKIE_NAME);
    expect(() => validator.validate(jar)).toThrow(
      new SessionValidationError(
        `Missing required cookie OSID scoped to domain gemini.google.com (required since Google's 2026-11-20 change; __Secure-OSID does not substitute). Run 'gemiterm auth' to authenticate.`,
      ),
    );
  });

  test("__Secure-OSID does not substitute for the host-only OSID", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = fullJar().map((c) => (c.name === OSID_COOKIE_NAME ? { ...c, name: "__Secure-OSID" } : c));
    expect(() => validator.validate(jar)).toThrow(/OSID scoped to domain gemini\.google\.com/);
    expect(() => validator.validate(jar)).toThrow(/gemiterm auth/);
  });

  test("OSID at the wrong domain does not satisfy the requirement", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = fullJar().map((c) =>
      c.name === OSID_COOKIE_NAME ? { ...c, domain: ".google.com" } : c,
    );
    expect(() => validator.validate(jar)).toThrow(/OSID scoped to domain gemini\.google\.com/);
  });

  test("expired OSID still satisfies tier-1 presence (expiry lives in the binding waiver)", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = tier1Complete().map((c) =>
      c.name === OSID_COOKIE_NAME ? { ...c, expires: past } : c,
    );
    // Binding not live (OSID expired, no triple) → PSIDTS required → absent →
    // the PSIDTS raise, NOT an OSID raise.
    expect(() => validator.validate(jar)).toThrow(/__Secure-1PSIDTS/);
    expect(() => validator.validate(jar)).not.toThrow(/OSID scoped to domain/);
  });

  test("raises on missing PSIDTS when the binding is not live", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    expect(() => validator.validate(expiredBindingTier1())).toThrow(
      new SessionValidationError(
        `Missing required cookie __Secure-1PSIDTS (the secondary binding is incomplete or expired, so it cannot be waived). Run 'gemiterm auth' to authenticate.`,
      ),
    );
  });

  test("raises on empty jar", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    expect(() => validator.validate([])).toThrow(SessionValidationError);
  });
});

describe("CookieValidator PSIDTS routability (required only while the binding is not live)", () => {
  test("no routability requirement when the binding waives PSIDTS (youtube-scoped PSIDTS tolerated)", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = [
      ...tier1Complete(),
      cookie({ name: PSIDTS_COOKIE_NAME, domain: ".youtube.com" }),
    ];
    expect(() => validator.validate(jar)).not.toThrow();
  });

  test("routability raise when the binding is not live and PSIDTS sits at the wrong scope", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = [
      ...expiredBindingTier1(),
      cookie({ name: PSIDTS_COOKIE_NAME, domain: ".youtube.com" }),
    ];
    expect(() => validator.validate(jar)).toThrow(
      new SessionValidationError(
        `Cookie __Secure-1PSIDTS is expired or not routable to https://gemini.google.com/app — present scopes: [.youtube.com]. Run 'gemiterm auth' to authenticate.`,
      ),
    );
  });

  test("wrong path scope is not routable when PSIDTS is required", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = [
      ...expiredBindingTier1(),
      cookie({ name: PSIDTS_COOKIE_NAME, path: "/accounts" }),
    ];
    expect(() => validator.validate(jar)).toThrow(SessionValidationError);
  });

  test("expired PSIDTS row is not routable when PSIDTS is required", () => {
    const validator = new CookieValidator({ logger: makeLogger() });
    const jar = [
      ...expiredBindingTier1(),
      cookie({ name: PSIDTS_COOKIE_NAME, expires: Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60 }),
    ];
    expect(() => validator.validate(jar)).toThrow(/expired or not routable/);
  });
});

describe("CookieValidator tier 2", () => {
  // Spec #38 note: SID is both tier-1 and a companion warn-set name, so any
  // jar that survives tier 1 necessarily has a companion and the warn-once
  // cannot fire through validate(). The warn-once mechanism itself is kept
  // unchanged (spec #38, ticket #41) — these pins hold the new relationship.
  test("a tier-1-valid jar never triggers the companion warn (SID joined tier 1)", () => {
    const logger = makeLogger();
    const validator = new CookieValidator({ logger });
    expect(() => validator.validate(minimalValidJar())).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("does not warn when companions are present", () => {
    const logger = makeLogger();
    const validator = new CookieValidator({ logger });
    validator.validate(fullJar());
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
