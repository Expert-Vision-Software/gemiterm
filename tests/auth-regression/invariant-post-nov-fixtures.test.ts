// Invariant: post-Nov-2026-11-20 fixture jar shapes (issue #40, spec #38,
// live ablation 2026-12-05). These fixtures are the shared vocabulary T3+
// (validator gate, rotation rung, capture gate) build policy tests on, so
// each name/domain set must pin its ablation row exactly and never drift.
// Shape-only assertions here: the policy consuming them lands in T1/T3, and
// the "must validate / must fail tier-1" contracts are documented on the
// fixture builders in fixtures.ts.
import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cookie } from "../../src/core/types.ts";
import { filterToGeminiDomains, isAllowedGeminiDomain } from "../../src/auth/auth-constants.ts";
import {
  postNovFullJar,
  bindingOnlyNoPsidtsJar,
  noOsidJar,
  expiredBindingJar,
} from "./fixtures.ts";

const POST_NOV_FIXTURES = [postNovFullJar, bindingOnlyNoPsidtsJar, noOsidJar, expiredBindingJar];

const FUTURE_WINDOW_SECONDS = 30 * 24 * 60 * 60; // "far future" = at least 30 days out

function nameDomainPairs(jar: Cookie[]): string[] {
  return jar.map((c) => `${c.name} @ ${c.domain}`).sort();
}

describe("auth-regression: post-Nov fixture shapes", () => {
  test("gemini.google.com passes isAllowedGeminiDomain via suffix match (domain-only filter)", () => {
    expect(isAllowedGeminiDomain("gemini.google.com")).toBe(true);
    expect(isAllowedGeminiDomain(".google.com")).toBe(true);
    expect(isAllowedGeminiDomain("accounts.google.com")).toBe(true);
    expect(isAllowedGeminiDomain(".youtube.com")).toBe(true);
    expect(isAllowedGeminiDomain("gemini.google.co.uk")).toBe(false);
  });

  test("postNovFullJar encodes ablation row 1 (full modern jar) exactly", () => {
    const jar = postNovFullJar();
    expect(jar.length).toBe(9);
    expect(nameDomainPairs(jar)).toEqual(
      [
        "SID @ .google.com",
        "__Secure-1PSID @ .google.com",
        "__Secure-1PSIDTS @ .google.com",
        "__Secure-1PSIDTS @ .youtube.com",
        "APISID @ .google.com",
        "SAPISID @ .google.com",
        "SIDCC @ .google.com",
        "OSID @ gemini.google.com",
        "LSID @ accounts.google.com",
      ].sort(),
    );
  });

  test("postNovFullJar: OSID is host-only on gemini.google.com and every row expires far future", () => {
    const now = Math.floor(Date.now() / 1000);
    const osid = postNovFullJar().filter((c) => c.name === "OSID");
    expect(osid.length).toBe(1);
    expect(osid[0].domain).toBe("gemini.google.com");
    for (const row of postNovFullJar()) {
      expect(row.expires).toBeGreaterThan(now + FUTURE_WINDOW_SECONDS);
    }
  });

  test("postNovFullJar keeps the old scope trap represented (youtube-scoped PSIDTS)", () => {
    const yt = postNovFullJar().find((c) => c.name === "__Secure-1PSIDTS" && c.domain === ".youtube.com");
    expect(yt).toBeDefined();
    // The trap only traps when the value differs from the routable .google.com row.
    const google = postNovFullJar().find((c) => c.name === "__Secure-1PSIDTS" && c.domain === ".google.com");
    expect(yt!.value).not.toBe(google!.value);
  });

  test("bindingOnlyNoPsidtsJar = postNovFullJar minus every PSIDTS row (ablation row 2)", () => {
    const jar = bindingOnlyNoPsidtsJar();
    expect(jar.some((c) => c.name.includes("PSIDTS"))).toBe(false);
    expect(nameDomainPairs(jar)).toEqual(
      nameDomainPairs(postNovFullJar()).filter((pair) => !pair.startsWith("__Secure-1PSIDTS ")),
    );
    // The binding must be intact for the waiver to apply.
    expect(jar.some((c) => c.name === "OSID" && c.domain === "gemini.google.com")).toBe(true);
    expect(jar.some((c) => c.name === "APISID")).toBe(true);
    expect(jar.some((c) => c.name === "SAPISID")).toBe(true);
    expect(jar.some((c) => c.name === "LSID" && c.domain === "accounts.google.com")).toBe(true);
  });

  test("noOsidJar = postNovFullJar minus the OSID row (ablation rows 3/6)", () => {
    const jar = noOsidJar();
    expect(jar.some((c) => c.name === "OSID")).toBe(false);
    expect(jar.some((c) => c.domain === "gemini.google.com")).toBe(false);
    expect(nameDomainPairs(jar)).toEqual(
      nameDomainPairs(postNovFullJar()).filter((pair) => !pair.startsWith("OSID ")),
    );
  });

  test("expiredBindingJar: binding rows expired, identity rows live, no PSIDTS", () => {
    const now = Math.floor(Date.now() / 1000);
    const jar = expiredBindingJar();
    for (const name of ["OSID", "APISID", "SAPISID", "LSID"]) {
      const row = jar.find((c) => c.name === name);
      expect(row, name).toBeDefined();
      expect(row!.expires, name).toBeLessThan(now);
    }
    for (const name of ["SID", "__Secure-1PSID"]) {
      const row = jar.find((c) => c.name === name);
      expect(row, name).toBeDefined();
      expect(row!.expires, name).toBeGreaterThan(now + FUTURE_WINDOW_SECONDS);
    }
    expect(jar.some((c) => c.name.includes("PSIDTS"))).toBe(false);
  });

  test("filterToGeminiDomains keeps every post-Nov row, including host-only OSID", () => {
    for (const build of POST_NOV_FIXTURES) {
      const jar = build();
      const filtered = filterToGeminiDomains(jar);
      expect(filtered.length, build.name).toBe(jar.length);
    }
    const osid = filterToGeminiDomains(postNovFullJar()).find((c) => c.name === "OSID");
    expect(osid?.domain).toBe("gemini.google.com");
  });

  test("every post-Nov fixture value is a synthetic.* marker — no real cookie values", () => {
    for (const build of POST_NOV_FIXTURES) {
      for (const row of build()) {
        expect(row.value, `${build.name} ${row.name}`).toMatch(/^synthetic\./);
      }
    }
  });
});

// Doc-pointer invariant (ticket #46, T8): the canonical lifecycle doc is the
// authority these fixture shapes were derived from (AGENTS.md docs authority
// order). These fixtures encode the 2026-12-05 ablation rows — the doc must
// keep recording them, name the executable policy, and reference the
// OpenSpec change — so a docs-only edit cannot silently drop the post-Nov
// rule the fixtures and the validator enforce.
describe("auth-regression: lifecycle doc records the post-Nov rule", () => {
  const doc = readFileSync(
    join(import.meta.dir, "..", "..", "docs", "auth-cookie-lifecycle.md"),
    "utf-8",
  );

  test("§3.3 carries the 2026-12-05 update marker", () => {
    expect(doc).toContain("UPDATED 2026-12-05");
  });

  test("the OSID requirement record is present (ablation rows 3/6: 302 without host-only OSID)", () => {
    expect(doc).toContain("`OSID` @ `gemini.google.com`");
    expect(doc).toContain("`__Secure-OSID` does not substitute");
    expect(doc).toContain("accounts.google.com/ServiceLogin");
  });

  test("the PSIDTS waiver is stated (binding live ⇒ PSIDTS optional)", () => {
    expect(doc).toContain("PSIDTS not required while the secondary binding is live");
  });

  test("§8 names the executable policy authority", () => {
    expect(doc).toContain("`src/auth/cookie-policy.ts`");
    expect(doc).toContain("executable authority");
  });

  test("the changelog references the OpenSpec change id", () => {
    expect(doc).toContain("openspec/changes/adapt-auth-2026-11");
  });
});
