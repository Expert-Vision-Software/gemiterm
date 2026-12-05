// Unit tests for the shared cookie-requirement policy (spec #38, ticket #39).
// The four exported predicates are the single rule set later tickets (T3–T7)
// wire into the validator, capture gate, status reporting, and recovery —
// these tests pin the policy contract itself, not any call site.
// Rules ported from notebooklm-py cookie_policy.py @d6344c73, adapted to
// Gemini's live-validated 2026-11-20 rules (research notes §2/§4):
//   - binding complete = OSID, OR APISID+SAPISID+LSID (LSID conjunct required)
//   - binding live = complete among unexpired rows
//   - tier-1 = __Secure-1PSID + SID + OSID on gemini.google.com
//   - __Secure-1PSIDTS required only when the binding is incomplete/expired
//   - rotate eligibility = SID + (OSID OR APISID+SAPISID) — no LSID conjunct
import { describe, test, expect } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { hasValidSecondaryBinding, secondaryBindingIsLive } from "../../src/auth/cookie-policy.ts";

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

function namesOf(rows: Cookie[]): Set<string> {
  return new Set(rows.map((r) => r.name));
}

describe("hasValidSecondaryBinding", () => {
  test("bare OSID alone completes the binding", () => {
    expect(hasValidSecondaryBinding(new Set(["OSID"]))).toBe(true);
  });

  test("APISID+SAPISID without bare LSID is NOT a valid binding", () => {
    expect(hasValidSecondaryBinding(new Set(["APISID", "SAPISID"]))).toBe(false);
  });

  test("APISID+SAPISID+LSID completes the binding", () => {
    expect(hasValidSecondaryBinding(new Set(["APISID", "SAPISID", "LSID"]))).toBe(true);
  });

  test("LSID without the APISID+SAPISID pair does not complete the binding", () => {
    expect(hasValidSecondaryBinding(new Set(["LSID"]))).toBe(false);
  });

  test("__Secure-OSID does not substitute for bare OSID", () => {
    expect(hasValidSecondaryBinding(new Set(["__Secure-OSID"]))).toBe(false);
  });

  test("empty name set has no binding", () => {
    expect(hasValidSecondaryBinding(new Set())).toBe(false);
  });
});
