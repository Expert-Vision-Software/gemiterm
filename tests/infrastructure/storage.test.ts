import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CookieStorage, ProfileManager } from "../../src/infrastructure/storage.ts";
import type { Cookie } from "../../src/core/types.ts";

const TEST_DIR = join(tmpdir(), "gemiterm-test-storage");

beforeEach(() => {
  process.env.GEMITERM_CONFIG_DIR = TEST_DIR;
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  delete process.env.GEMITERM_CONFIG_DIR;
});

function makeValidCookies(): Cookie[] {
  const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
  // Tier-1-valid modern jar (spec #38): PSID + PSIDTS + SID + host-only OSID
  // @ gemini.google.com.
  return [
    {
      name: "__Secure-1PSID",
      value: "test-psid-value",
      domain: ".google.com",
      path: "/",
      expires: farFuture,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "__Secure-1PSIDTS",
      value: "test-psidts-value",
      domain: ".google.com",
      path: "/",
      expires: farFuture,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "SID",
      value: "test-sid-value",
      domain: ".google.com",
      path: "/",
      expires: farFuture,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "OSID",
      value: "test-osid-value",
      domain: "gemini.google.com",
      path: "/",
      expires: farFuture,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ];
}

function makeExpiredCookies(): Cookie[] {
  const past = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
  return [
    {
      name: "__Secure-1PSID",
      value: "expired-psid",
      domain: ".google.com",
      path: "/",
      expires: past,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "__Secure-1PSIDTS",
      value: "expired-psidts",
      domain: ".google.com",
      path: "/",
      expires: past,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ];
}

describe("CookieStorage", () => {
  let storage: CookieStorage;

  beforeEach(() => {
    storage = new CookieStorage();
  });

  test("saves and loads cookies for a profile", async () => {
    const cookies = makeValidCookies();
    await storage.save("test-profile", cookies);

    const loaded = await storage.load("test-profile");
    expect(loaded).toHaveLength(4);
    expect(loaded[0].name).toBe("__Secure-1PSID");
    expect(loaded[1].name).toBe("__Secure-1PSIDTS");
    expect(loaded[2].name).toBe("SID");
    expect(loaded[3].name).toBe("OSID");
  });

  test("throws when loading non-existent profile", async () => {
    await expect(storage.load("nonexistent")).rejects.toThrow("No storage state found");
  });

  test("deletes profile directory", async () => {
    await storage.save("to-delete", makeValidCookies());
    expect(existsSync(join(TEST_DIR, "profiles", "to-delete"))).toBe(true);

    await storage.delete("to-delete");
    expect(existsSync(join(TEST_DIR, "profiles", "to-delete"))).toBe(false);
  });

  test("delete is a no-op for non-existent profile", async () => {
    await expect(storage.delete("nonexistent")).resolves.toBeUndefined();
  });

  test("list returns empty array when no profiles exist", async () => {
    expect(await storage.list()).toEqual([]);
  });

  test("list returns saved profile names", async () => {
    await storage.save("alpha", makeValidCookies());
    await storage.save("beta", makeValidCookies());

    const names = await storage.list();
    expect(names).toContain("alpha");
    expect(names).toContain("beta");
  });

  test("overwrites existing cookies on save", async () => {
    await storage.save("overwrite", makeValidCookies());
    const newCookies = [
      { ...makeValidCookies()[0], value: "new-value" },
      { ...makeValidCookies()[1], value: "new-ts-value" },
    ];
    await storage.save("overwrite", newCookies);

    const loaded = await storage.load("overwrite");
    expect(loaded[0].value).toBe("new-value");
  });
});

describe("ProfileManager", () => {
  let manager: ProfileManager;

  beforeEach(() => {
    manager = new ProfileManager();
  });

  test("create creates profile directory", async () => {
    await manager.create("new-profile");
    expect(existsSync(join(TEST_DIR, "profiles", "new-profile"))).toBe(true);
  });

  test("create sets first profile as default", async () => {
    await manager.create("first");
    expect(await manager.getDefault()).toBe("first");
  });

  test("create does not change default if profiles already exist", async () => {
    await manager.create("first");
    await manager.create("second");
    expect(await manager.getDefault()).toBe("first");
  });

  test("create throws if profile already exists", async () => {
    await manager.create("dup");
    await expect(manager.create("dup")).rejects.toThrow("already exists");
  });

  test("delete removes profile directory and resets default", async () => {
    await manager.create("p1");
    await manager.create("p2");
    await manager.setDefault("p1");

    await manager.delete("p1");
    expect(await manager.getDefault()).toBe("p2");
    expect(await manager.list()).not.toContain("p1");
  });

  test("delete resets default to remaining profile", async () => {
    await manager.create("solo");
    await manager.delete("solo");
    expect(await manager.list()).toEqual([]);
  });

  test("rename moves profile directory", async () => {
    await manager.create("old-name");
    await manager.rename("old-name", "new-name");

    expect(await manager.list()).toContain("new-name");
    expect(await manager.list()).not.toContain("old-name");
    expect(existsSync(join(TEST_DIR, "profiles", "new-name"))).toBe(true);
    expect(existsSync(join(TEST_DIR, "profiles", "old-name"))).toBe(false);
  });

  test("rename updates default if renamed profile was default", async () => {
    await manager.create("default-profile");
    await manager.rename("default-profile", "renamed");

    expect(await manager.getDefault()).toBe("renamed");
  });

  test("rename throws if source does not exist", async () => {
    await expect(manager.rename("nope", "dest")).rejects.toThrow("does not exist");
  });

  test("rename throws if destination already exists", async () => {
    await manager.create("a");
    await manager.create("b");
    await expect(manager.rename("a", "b")).rejects.toThrow("already exists");
  });

  test("setDefault throws if profile does not exist", async () => {
    await expect(manager.setDefault("ghost")).rejects.toThrow("does not exist");
  });

  test("setDefault sets the default profile name", async () => {
    await manager.create("p1");
    await manager.create("p2");
    await manager.setDefault("p2");
    expect(await manager.getDefault()).toBe("p2");
  });

  test("getStatus returns correct data for existing valid profile", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    await storage.save("active", makeValidCookies());

    const status = await mgr.getStatus("active");
    expect(status.exists).toBe(true);
    expect(status.isActive).toBe(true);
    expect(status.expiresAt).not.toBeNull();
    expect(status.lastUsedAt).not.toBeNull();
    expect(status.isDefault).toBe(false);
  });

  test("getStatus returns inactive for expired cookies", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    await storage.save("expired", makeExpiredCookies());

    const status = await mgr.getStatus("expired");
    expect(status.exists).toBe(true);
    expect(status.isActive).toBe(false);
  });

  test("getStatus returns active for session cookies (expires: -1)", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const sessionCookies: Cookie[] = [
      {
        name: "__Secure-1PSID",
        value: "psid",
        domain: ".google.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "__Secure-1PSIDTS",
        value: "psidts",
        domain: ".google.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "SID",
        value: "sid",
        domain: ".google.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "OSID",
        value: "osid",
        domain: "gemini.google.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ];
    await storage.save("session", sessionCookies);

    const status = await mgr.getStatus("session");
    expect(status.exists).toBe(true);
    expect(status.isActive).toBe(true);
    expect(status.expiresAt).toBeNull();
  });

  test("getStatus returns not exists for missing profile", async () => {
    const status = await manager.getStatus("missing");
    expect(status.exists).toBe(false);
    expect(status.isActive).toBe(false);
  });

  test("getStatus marks the default profile", async () => {
    await manager.create("def");
    const status = await manager.getStatus("def");
    expect(status.isDefault).toBe(true);
  });

  // Binding-aware isActive (spec #38, ticket #41): active requires the tier-1
  // set (PSID + SID + host-only OSID @ gemini.google.com) and PSIDTS presence
  // or a live secondary binding — replacing the name-only PSID+PSIDTS check.
  test("status is binding-aware: PSIDTS-less jar with a live OSID binding is active", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const jar = makeValidCookies().filter((c) => c.name !== "__Secure-1PSIDTS");
    await storage.save("binding-live", jar);

    const status = await mgr.getStatus("binding-live");
    expect(status.isActive).toBe(true);
  });

  test("status is binding-aware: expired binding rows without PSIDTS are inactive", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const past = Math.floor(Date.now() / 1000) - 3600;
    // Identity rows (PSID, SID) stay far-future so binding expiry is the only
    // inactivity cause; the OSID anchor expired and there is no PSIDTS.
    const jar = makeValidCookies()
      .filter((c) => c.name !== "__Secure-1PSIDTS")
      .map((c) => (c.name === "OSID" ? { ...c, expires: past } : c));
    await storage.save("binding-expired", jar);

    const status = await mgr.getStatus("binding-expired");
    expect(status.isActive).toBe(false);
  });

  test("status is binding-aware: a jar missing the tier-1 OSID row is inactive", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const jar = makeValidCookies().filter((c) => c.name !== "OSID");
    await storage.save("no-osid", jar);

    const status = await mgr.getStatus("no-osid");
    expect(status.isActive).toBe(false);
  });

  test("status is binding-aware: the legacy name-only PSID+PSIDTS jar is inactive", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
    await storage.save("legacy", [
      { name: "__Secure-1PSID", value: "p", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "__Secure-1PSIDTS", value: "t", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
    ]);

    const status = await mgr.getStatus("legacy");
    expect(status.isActive).toBe(false);
  });

  // Policy-aware isActive expiry gate (review rulings 2026-12-05, spec #38):
  // the freshness check weighs only rows the policy requires — PSID/SID
  // always, PSIDTS only while the secondary binding is NOT live
  // (cookie-policy.ts secondaryBindingIsLive, the same predicate
  // validateCookies consults); session-scoped rows (expires <= 0) stay
  // null-means-active.
  test("status expiry is policy-aware: an expired PSIDTS under a live binding stays active", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const past = Math.floor(Date.now() / 1000) - 3600;
    const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
    // PSID/SID session-scoped (never expiry-weighed), PSIDTS expired but
    // WAIVED by the live OSID binding: the validator accepts this jar, so
    // the expiry gate must not veto it either.
    await storage.save("waived-expired-psidts", [
      { name: "__Secure-1PSID", value: "p", domain: ".google.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "__Secure-1PSIDTS", value: "t", domain: ".google.com", path: "/", expires: past, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "SID", value: "s", domain: ".google.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "OSID", value: "o", domain: "gemini.google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
    ]);

    const status = await mgr.getStatus("waived-expired-psidts");
    expect(status.isActive).toBe(true);
  });

  test("status expiry is policy-aware: an expired PSIDTS without a live binding is inactive", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const past = Math.floor(Date.now() / 1000) - 3600;
    const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
    // Identity rows stay far-future so the PSIDTS expiry is the ONLY
    // inactivity cause. The OSID anchor is present-but-expired, so the
    // secondary binding is NOT live, the PSIDTS is required, and its expired
    // freshness vetoes — validateCookies alone cannot catch this (its
    // PSIDTS/OSID checks are presence-only), which is exactly why the expiry
    // gate must be policy-aware.
    await storage.save("expired-psidts-no-binding", [
      { name: "__Secure-1PSID", value: "p", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "__Secure-1PSIDTS", value: "t", domain: ".google.com", path: "/", expires: past, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "SID", value: "s", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "OSID", value: "o", domain: "gemini.google.com", path: "/", expires: past, httpOnly: true, secure: true, sameSite: "Lax" },
    ]);

    const status = await mgr.getStatus("expired-psidts-no-binding");
    expect(status.isActive).toBe(false);
  });

  test("status expiry is policy-aware: an expired PSID deactivates even when a live binding waives PSIDTS", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    const past = Math.floor(Date.now() / 1000) - 3600;
    const farFuture = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
    // PSID freshness is ALWAYS required (tier-1 identity row): a future
    // PSIDTS must not mask its expiry in the max.
    await storage.save("expired-psid-live-binding", [
      { name: "__Secure-1PSID", value: "p", domain: ".google.com", path: "/", expires: past, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "__Secure-1PSIDTS", value: "t", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "SID", value: "s", domain: ".google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "OSID", value: "o", domain: "gemini.google.com", path: "/", expires: farFuture, httpOnly: true, secure: true, sameSite: "Lax" },
    ]);

    const status = await mgr.getStatus("expired-psid-live-binding");
    expect(status.isActive).toBe(false);
  });

  test("getAllStatuses returns all profile statuses", async () => {
    const storage = new CookieStorage();
    const mgr = new ProfileManager(storage);
    await storage.save("active", makeValidCookies());
    await storage.save("expired", makeExpiredCookies());

    const statuses = await mgr.getAllStatuses();
    expect(statuses).toHaveLength(2);
    const active = statuses.find((s) => s.name === "active")!;
    const expired = statuses.find((s) => s.name === "expired")!;
    expect(active.isActive).toBe(true);
    expect(expired.isActive).toBe(false);
  });
});
