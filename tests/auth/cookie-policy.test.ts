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
import {
  hasValidSecondaryBinding,
  missingRequiredCookies,
  rotateEligible,
  secondaryBindingIsLive,
} from "../../src/auth/cookie-policy.ts";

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

describe("secondaryBindingIsLive", () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 3600;

  test("binding rows with future expiry are live", () => {
    const rows = [
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: future }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(true);
  });

  test("expired binding rows are not live (binding incomplete among unexpired rows)", () => {
    const rows = [
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: past }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(false);
  });

  test("expired OSID falls back to the triple, which an expired LSID does not satisfy", () => {
    const rows = [
      cookie({ name: "OSID", domain: "gemini.google.com", expires: past }),
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(false);
  });

  test("expired OSID plus live triple is live", () => {
    const rows = [
      cookie({ name: "OSID", domain: "gemini.google.com", expires: past }),
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: future }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(true);
  });

  test("session cookies (expires <= 0) count as live", () => {
    const rows = [
      cookie({ name: "APISID", expires: -1 }),
      cookie({ name: "SAPISID", expires: 0 }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: -1 }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(true);
  });

  test("absent expires field counts as a live session cookie", () => {
    const rows = [cookie({ name: "APISID" }), cookie({ name: "SAPISID" }), cookie({ name: "LSID", domain: "accounts.google.com" })];
    for (const row of rows) {
      delete (row as Partial<Cookie>).expires;
    }
    expect(secondaryBindingIsLive(rows)).toBe(true);
  });

  test("string numeric expiry is parsed as epoch seconds", () => {
    const rows = [
      cookie({ name: "APISID", expires: `${future}` as unknown as number }),
      cookie({ name: "SAPISID", expires: `${future}` as unknown as number }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: `${future}` as unknown as number }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(true);

    const expiredStrings = rows.map((r) => ({ ...r, expires: `${past}` as unknown as number }));
    expect(secondaryBindingIsLive(expiredStrings)).toBe(false);
  });

  test("malformed expiry does not count the row (pair without LSID fails)", () => {
    const rows = [
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: "not-a-date" as unknown as number }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(false);
  });

  test("non-numeric expires type does not count the row", () => {
    const rows = [
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: true as unknown as number }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(false);
  });

  test("empty-string expiry is malformed and does not count the row", () => {
    const rows = [
      cookie({ name: "APISID", expires: future }),
      cookie({ name: "SAPISID", expires: future }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: "" as unknown as number }),
    ];
    expect(secondaryBindingIsLive(rows)).toBe(false);
  });
});

describe("missingRequiredCookies (name-only variant)", () => {
  test("reports every absent tier-1 name for a minimal jar", () => {
    const missing = missingRequiredCookies(new Set(["__Secure-1PSID"]));
    expect([...missing].sort()).toEqual(["OSID", "SID", "__Secure-1PSIDTS"]);
  });

  test("full tier-1 name set has nothing missing", () => {
    const missing = missingRequiredCookies(new Set(["__Secure-1PSID", "SID", "OSID", "__Secure-1PSIDTS"]));
    expect(missing.size).toBe(0);
  });

  test("waives absent PSIDTS when the names carry a complete binding (OSID still tier-1)", () => {
    const missing = missingRequiredCookies(new Set(["__Secure-1PSID", "SID", "APISID", "SAPISID", "LSID"]));
    expect(missing).toEqual(new Set(["OSID"]));
  });

  test("keeps PSIDTS missing when the binding pair lacks LSID", () => {
    const missing = missingRequiredCookies(new Set(["__Secure-1PSID", "SID", "APISID", "SAPISID"]));
    expect([...missing].sort()).toEqual(["OSID", "__Secure-1PSIDTS"]);
  });

  test("present PSIDTS is never reported missing even with an incomplete binding", () => {
    const missing = missingRequiredCookies(new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS"]));
    expect([...missing]).toEqual(["OSID"]);
  });
});

describe("missingRequiredCookies (rows-aware variant)", () => {
  test("OSID host-only on gemini.google.com satisfies the tier-1 OSID requirement", () => {
    const names = new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS", "OSID"]);
    const rows = [cookie({ name: "OSID", domain: "gemini.google.com" })];
    expect(missingRequiredCookies(names, rows).size).toBe(0);
  });

  test("OSID on .google.com does NOT satisfy the tier-1 OSID requirement", () => {
    const names = new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS", "OSID"]);
    const rows = [cookie({ name: "OSID", domain: ".google.com" })];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["OSID"]));
  });

  test("OSID on accounts.google.com does NOT satisfy the tier-1 OSID requirement", () => {
    const names = new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS", "OSID"]);
    const rows = [cookie({ name: "OSID", domain: "accounts.google.com" })];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["OSID"]));
  });

  test("__Secure-OSID on gemini.google.com does NOT satisfy the requirement (name must be bare OSID)", () => {
    const names = new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS", "__Secure-OSID"]);
    const rows = [cookie({ name: "__Secure-OSID", domain: "gemini.google.com" })];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["OSID"]));
  });

  test("a live binding among rows waives absent PSIDTS (OSID still tier-1)", () => {
    const names = new Set(["__Secure-1PSID", "SID", "APISID", "SAPISID", "LSID"]);
    const rows = [
      cookie({ name: "APISID" }),
      cookie({ name: "SAPISID" }),
      cookie({ name: "LSID", domain: "accounts.google.com" }),
    ];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["OSID"]));
  });

  test("an expired binding does NOT waive absent PSIDTS", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const names = new Set(["__Secure-1PSID", "SID", "OSID", "APISID", "SAPISID", "LSID"]);
    const rows = [
      cookie({ name: "OSID", domain: "gemini.google.com", expires: past }),
      cookie({ name: "APISID", expires: past }),
      cookie({ name: "SAPISID", expires: past }),
      cookie({ name: "LSID", domain: "accounts.google.com", expires: past }),
    ];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["__Secure-1PSIDTS"]));
  });

  test("a live OSID row waives absent PSIDTS on its own", () => {
    const names = new Set(["__Secure-1PSID", "SID"]);
    const rows = [cookie({ name: "OSID", domain: "gemini.google.com" })];
    expect(missingRequiredCookies(names, rows).size).toBe(0);
  });

  test("OSID tier-1 presence is expiry-agnostic; only the PSIDTS waiver is liveness-aware", () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const names = new Set(["__Secure-1PSID", "SID", "__Secure-1PSIDTS", "OSID"]);
    const rows = [cookie({ name: "OSID", domain: "gemini.google.com", expires: past })];
    // Expired OSID still counts as present for tier 1, but the expired
    // binding means PSIDTS would be required if it were absent (it is not).
    expect(missingRequiredCookies(names, rows).size).toBe(0);
  });

  test("rows cannot express what names leave out: absent tier-1 names still report", () => {
    const names = new Set(["SID"]);
    const rows = [cookie({ name: "OSID", domain: "gemini.google.com" })];
    expect(missingRequiredCookies(names, rows)).toEqual(new Set(["__Secure-1PSID"]));
  });
});

describe("rotateEligible", () => {
  test("SID + OSID is eligible", () => {
    expect(rotateEligible(new Set(["SID", "OSID"]))).toBe(true);
  });

  test("SID + APISID+SAPISID is eligible WITHOUT LSID (deliberately weaker than session binding)", () => {
    expect(rotateEligible(new Set(["SID", "APISID", "SAPISID"]))).toBe(true);
  });

  test("missing SID is never eligible", () => {
    expect(rotateEligible(new Set(["OSID"]))).toBe(false);
    expect(rotateEligible(new Set(["APISID", "SAPISID"]))).toBe(false);
    expect(rotateEligible(new Set(["OSID", "APISID", "SAPISID"]))).toBe(false);
  });

  test("SID + LSID alone is not eligible (LSID is not a rotatable anchor)", () => {
    expect(rotateEligible(new Set(["SID", "LSID"]))).toBe(false);
  });

  test("SID + full triple is eligible", () => {
    expect(rotateEligible(new Set(["SID", "APISID", "SAPISID", "LSID"]))).toBe(true);
  });

  test("__Secure-OSID does not make an eligible set", () => {
    expect(rotateEligible(new Set(["SID", "__Secure-OSID", "APISID", "SAPISID"]))).toBe(true);
    expect(rotateEligible(new Set(["SID", "__Secure-OSID"]))).toBe(false);
  });

  test("empty set is not eligible", () => {
    expect(rotateEligible(new Set())).toBe(false);
  });

  test("rotate eligibility is weaker than session-validity binding (pinned asymmetry)", () => {
    const names = new Set(["SID", "APISID", "SAPISID"]);
    expect(rotateEligible(names)).toBe(true);
    expect(hasValidSecondaryBinding(names)).toBe(false);
  });
});
