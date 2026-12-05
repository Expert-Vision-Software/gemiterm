// Invariant: validator tier-1/tier-2 contract (#2061 class, fix-4 task 2.5;
// re-pinned for spec #38 / tickets #48+#41, 2026-12-05). tier-1 raises on
// absent __Secure-1PSID / SID / host-only OSID @ gemini.google.com; PSIDTS is
// required (and routability enforced) only while the secondary binding is
// incomplete or expired; tier-2 warns once on a companion-less jar.
// The four T2 fixture jars must validate/fail exactly per the #38 ablation
// table (full jar passes; binding-only-no-PSIDTS passes; no-OSID fails
// naming cookie+domain+remedy; expired binding fails via the PSIDTS path).
import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { CookieValidator } from "../../src/auth/cookie-validation.ts";
import { OSID_COOKIE_NAME, OSID_REQUIRED_DOMAIN, PSIDTS_COOKIE_NAME } from "../../src/auth/auth-constants.ts";
import {
  postNovFullJar,
  bindingOnlyNoPsidtsJar,
  noOsidJar,
  expiredBindingJar,
  freshFullJar,
} from "./fixtures.ts";
import { setupIsolation, teardownIsolation, withPsidts, makeLogger } from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

function validatorWithWarnLog() {
  const warnCalls: string[] = [];
  const logger = {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock((msg: string) => void warnCalls.push(msg)),
    error: mock(() => {}),
  };
  return { validator: new CookieValidator({ logger: logger as never }), warnCalls };
}

function quietValidator() {
  return new CookieValidator({ logger: makeLogger() as never });
}

/** expiredBindingJar plus a PSIDTS row — PSIDTS is required (binding expired). */
function expiredBindingWithPsidts(domain: string, expires?: number): Cookie[] {
  return [
    ...expiredBindingJar(),
    {
      name: PSIDTS_COOKIE_NAME,
      value: "synthetic.psidts.required",
      domain,
      path: "/",
      expires: expires ?? Math.floor(Date.now() / 1000) + 180 * 24 * 60 * 60,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ];
}

describe("auth-regression: post-Nov fixture ablation contracts (#38 table)", () => {
  test("postNovFullJar (ablation row 1) passes validation", () => {
    expect(() => quietValidator().validate(postNovFullJar())).not.toThrow();
  });

  test("bindingOnlyNoPsidtsJar (ablation row 2) passes — live binding waives PSIDTS", () => {
    expect(() => quietValidator().validate(bindingOnlyNoPsidtsJar())).not.toThrow();
  });

  test("noOsidJar (ablation rows 3/6) fails naming OSID, the gemini.google.com domain, and the remedy", () => {
    expect(() => quietValidator().validate(noOsidJar())).toThrow(/OSID/);
    expect(() => quietValidator().validate(noOsidJar())).toThrow(/gemini\.google\.com/);
    expect(() => quietValidator().validate(noOsidJar())).toThrow(/gemiterm auth/);
  });

  test("expiredBindingJar fails via the PSIDTS-required path, not the OSID tier-1 path", () => {
    expect(() => quietValidator().validate(expiredBindingJar())).toThrow(/__Secure-1PSIDTS/);
    expect(() => quietValidator().validate(expiredBindingJar())).not.toThrow(/OSID scoped to domain/);
  });

  test("the pre-Nov full-jar shape (no OSID) no longer passes tier 1", () => {
    expect(() => quietValidator().validate(freshFullJar())).toThrow(/OSID/);
  });
});

describe("auth-regression: validator contract", () => {
  test("tier-1 raises on absent __Secure-1PSID", () => {
    const jar = postNovFullJar().filter((c) => c.name !== "__Secure-1PSID");
    expect(() => quietValidator().validate(jar)).toThrow(/__Secure-1PSID/);
  });

  test("tier-1 raises on absent SID", () => {
    const jar = postNovFullJar().filter((c) => c.name !== "SID");
    expect(() => quietValidator().validate(jar)).toThrow(/Missing required cookie SID/);
  });

  test("tier-1 raises on absent OSID (name+domain)", () => {
    const jar = postNovFullJar().filter((c) => c.name !== OSID_COOKIE_NAME);
    expect(() => quietValidator().validate(jar)).toThrow(/Missing required cookie OSID scoped to domain gemini\.google\.com/);
  });

  test("tier-1: __Secure-OSID does not count as the required host-only OSID", () => {
    const jar = postNovFullJar().map((c) =>
      c.name === OSID_COOKIE_NAME ? { ...c, name: "__Secure-OSID" } : c,
    );
    expect(jar.some((c) => c.domain === OSID_REQUIRED_DOMAIN)).toBe(true);
    expect(() => quietValidator().validate(jar)).toThrow(/OSID scoped to domain gemini\.google\.com/);
  });

  test("PSIDTS waiver: a jar whose binding is live passes with PSIDTS present at a non-routable scope", () => {
    const jar = postNovFullJar().map((c) =>
      c.name === PSIDTS_COOKIE_NAME && c.domain === ".google.com" ? { ...c, domain: ".example.com" } : c,
    );
    // The .google.com PSIDTS row moved away; the remaining PSIDTS rows are not
    // routable — yet the jar passes because the OSID binding waives PSIDTS.
    expect(() => quietValidator().validate(jar)).not.toThrow();
  });

  test("routability raise applies only while PSIDTS is required (binding expired)", () => {
    const jar = expiredBindingWithPsidts(".youtube.com");
    expect(() => quietValidator().validate(jar)).toThrow(/routable/);
  });

  test("routability raise names the offending scope when PSIDTS is present-but-unroutable", () => {
    const jar = expiredBindingWithPsidts(".youtube.com");
    expect(() => quietValidator().validate(jar)).toThrow(/present scopes: \[\.youtube\.com\]/);
  });

  test("routability raise fires for an expired PSIDTS row when the binding is expired too", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const jar = expiredBindingWithPsidts(".google.com", past);
    expect(() => quietValidator().validate(jar)).toThrow(/expired or not routable/);
  });

  test("expired PSIDTS with a LIVE binding passes (expiry interplay: waiver wins)", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const jar = postNovFullJar().map((c) =>
      c.name === PSIDTS_COOKIE_NAME ? { ...c, expires: past } : c,
    );
    expect(() => quietValidator().validate(jar)).not.toThrow();
  });

  // Spec #38 note: tier-2's companion warn-once is unreachable through
  // validate() now that SID (a companion name) joined tier 1 — every
  // tier-1-valid jar carries a companion. The old pins (warn-once on a
  // companion-less PSID+PSIDTS jar) pinned the pre-#38 tier-1 contract and
  // are replaced by the relationship pins below; the warn-once code itself
  // is unchanged (ticket #41).
  test("tier-2 never warns on jars that pass tier 1 (SID is both tier-1 and companion)", () => {
    const { validator, warnCalls } = validatorWithWarnLog();
    validator.validate(postNovFullJar());
    validator.validate(bindingOnlyNoPsidtsJar());
    validator.validate(expiredBindingWithPsidts(".google.com"));
    expect(warnCalls.length).toBe(0);
  });

  test("tier-2 is silent on a full jar", () => {
    const { validator, warnCalls } = validatorWithWarnLog();
    validator.validate(postNovFullJar());
    expect(warnCalls.filter((c) => /companion/.test(c)).length).toBe(0);
  });

  test("withPsidts keeps rewriting every PSIDTS row on the modern jar (harness helper)", () => {
    const jar = withPsidts(postNovFullJar(), "rewritten-ts");
    for (const c of jar) {
      if (c.name === PSIDTS_COOKIE_NAME) {
        expect(c.value).toBe("rewritten-ts");
      }
    }
    expect(() => quietValidator().validate(jar)).not.toThrow();
  });
});
