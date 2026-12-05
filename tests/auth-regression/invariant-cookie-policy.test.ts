// Invariant: cookie-policy contract (spec #38, ticket #39).
// Pins the shared rule set later tickets wire into validator, capture gate,
// status, and recovery, so the surfaces cannot drift apart:
//   - a live secondary binding waives absent __Secure-1PSIDTS (OSID is still
//     tier-1 and is never waived),
//   - an OSID-less jar never passes tier 1,
//   - an expired binding does NOT waive __Secure-1PSIDTS,
//   - rotate eligibility is deliberately weaker than session-validity binding.
// Shapes come from tests/auth-regression/fixtures.ts (synthetic values only).
import { describe, test, expect } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import {
  hasValidSecondaryBinding,
  missingRequiredCookies,
  rotateEligible,
  secondaryBindingIsLive,
} from "../../src/auth/cookie-policy.ts";
import { freshFullJar, trimmedFourCookieJar } from "./fixtures.ts";

function namesOf(rows: Cookie[]): Set<string> {
  return new Set(rows.map((r) => r.name));
}

function withoutPsidts(jar: Cookie[]): Cookie[] {
  return jar.filter((c) => !c.name.startsWith("__Secure-") || !c.name.endsWith("PSIDTS"));
}

function ageBindingRows(jar: Cookie[], epoch: number): Cookie[] {
  const bindingNames = new Set(["APISID", "SAPISID", "LSID"]);
  return jar.map((c) => (bindingNames.has(c.name) ? { ...c, expires: epoch } : c));
}

describe("auth-regression: cookie-policy contract", () => {
  test("a binding-only jar (freshFullJar minus PSIDTS) waives PSIDTS but never OSID", () => {
    const jar = withoutPsidts(freshFullJar());
    const missing = missingRequiredCookies(namesOf(jar), jar);
    expect(missing.has("__Secure-1PSIDTS")).toBe(false);
    expect(missing.has("OSID")).toBe(true);
  });

  test("an OSID-less jar never passes tier 1 (trimmed four-cookie bug jar)", () => {
    const jar = trimmedFourCookieJar();
    const missing = missingRequiredCookies(namesOf(jar), jar);
    expect(missing.has("OSID")).toBe(true);
    expect(missing.has("SID")).toBe(true);
  });

  test("an expired binding does NOT waive absent PSIDTS", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const jar = ageBindingRows(withoutPsidts(freshFullJar()), past);
    expect(secondaryBindingIsLive(jar)).toBe(false);
    const missing = missingRequiredCookies(namesOf(jar), jar);
    expect(missing.has("__Secure-1PSIDTS")).toBe(true);
  });

  test("a live binding via session-expiry rows (expires -1) DOES waive absent PSIDTS", () => {
    const jar = ageBindingRows(withoutPsidts(freshFullJar()), -1);
    expect(secondaryBindingIsLive(jar)).toBe(true);
    const missing = missingRequiredCookies(namesOf(jar), jar);
    expect(missing.has("__Secure-1PSIDTS")).toBe(false);
    expect(missing.has("OSID")).toBe(true);
  });

  test("rotate eligibility is weaker than session-validity binding (pinned asymmetry)", () => {
    const jar = freshFullJar()
      .filter((c) => c.name !== "LSID")
      .filter((c) => c.name !== "OSID");
    const names = namesOf(jar);
    expect(rotateEligible(names)).toBe(true);
    expect(hasValidSecondaryBinding(names)).toBe(false);
  });

  test("the pre-2026-11-20 fixture shape (no OSID) is no longer tier-1-complete", () => {
    const missing = missingRequiredCookies(namesOf(freshFullJar()), freshFullJar());
    expect(missing.has("OSID")).toBe(true);
    expect(missing.has("__Secure-1PSID")).toBe(false);
    expect(missing.has("SID")).toBe(false);
  });
});
