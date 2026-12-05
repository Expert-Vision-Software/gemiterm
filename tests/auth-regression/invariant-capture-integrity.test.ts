// Invariant: full-jar capture integrity + PSIDTS rotation propagation (fix-4 tasks 2.1-2.3).
// Historical classes: H6/REQUIRED_COOKIES name-filter, discarded rotation,
// save-on-login-page. Asserts on the on-disk storage_state.json artifact.
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type { Cookie } from "../../src/core/types.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { RotationCooldown } from "../../src/auth/rotation-cooldown.ts";
import { RecoveryRung } from "../../src/auth/recovery.ts";
import { PlaywrightCliError } from "../../src/services/playwright-cli-driver.ts";
import { LoginCancelledError, LoginTimeoutError, LoginUnroutableError } from "../../src/core/errors.ts";
import {
  postNovFullJar,
  trimmedFourCookieJar,
  bindingOnlyNoPsidtsJar,
  noOsidJar,
  expiredBindingJar,
} from "./fixtures.ts";
import {
  TEST_DIR,
  setupIsolation,
  teardownIsolation,
  makeDriver,
  makeLogger,
  makeSessionDeps,
  makeSession,
  persistingRefresher,
  psidtsValue,
  withPsidts,
} from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

const jarPath = (profile: string) => join(TEST_DIR, "profiles", profile, "storage_state.json");

function cookie(name: string, value: string, domain = ".google.com"): Cookie {
  return {
    name,
    value,
    domain,
    path: "/",
    expires: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

describe("auth-regression: full-jar capture integrity", () => {
  test("capture persists every offered cookie; no name-subset filter can reduce it", async () => {
    const fullJar = postNovFullJar();
    const persisted: Cookie[][] = [];
    const cookieStore = new CookieStore();
    const originalSave = cookieStore.saveFullJar.bind(cookieStore);
    cookieStore.saveFullJar = async (profile, cookies) => {
      persisted.push(cookies);
      return originalSave(profile, cookies);
    };

    const deps = makeSessionDeps({ cookieStore, driver: makeDriver(fullJar) });
    await makeSession(deps).captureLogin("test-profile");

    // Every offered cookie name reached the persist call...
    const saved = persisted[0] ?? [];
    expect(new Set(saved.map((c) => c.name))).toEqual(new Set(fullJar.map((c) => c.name)));
    expect(saved.length).toBe(fullJar.length);
    // ...and every offered cookie is on disk, grouped by name.
    const disk = JSON.parse(readFileSync(jarPath("test-profile"), "utf-8")).cookies as Cookie[];
    expect(new Set(disk.map((c) => c.name))).toEqual(new Set(fullJar.map((c) => c.name)));
    expect(disk.length).toBe(fullJar.length);
  });

  test("trimmed 4-cookie jar (pre-#38 artifact) never satisfies the gate; nothing persists", async () => {
    // Deliberate re-pin (spec #38, ticket #44): the historical artifact shape
    // (PSID/PSIDTS only, no SID/OSID) has a gemini-routable PSID/PSIDTS pair,
    // so under fix-7 it passed the gate and died at the pre-save backstop.
    // Post-Nov tier-1 makes OSID a gate requirement, so the GATE itself now
    // rejects it — state-save is never read, the capture fails as
    // LoginUnroutableError (with the OSID-naming guidance), and the
    // pre-existing jar stays byte-for-byte. The backstop keeps its own pin
    // in the routable-gate/unroutable-state test below.
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const trimmedJar = trimmedFourCookieJar();
    const driver = makeDriver(trimmedJar);
    const deps = makeSessionDeps({ cookieStore, driver });
    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 })).rejects.toBeInstanceOf(
      LoginUnroutableError,
    );

    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
  });
});

describe("auth-regression: PSIDTS rotation propagation", () => {
  test("facade refresh() propagates the rotated PSIDTS value to disk", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const rotatedValue = `rotated-psidts-${Date.now()}`;
    const refresher = persistingRefresher(cookieStore, () => withPsidts(postNovFullJar(), rotatedValue));

    const deps = makeSessionDeps({ cookieStore, refresher, cooldown: new RotationCooldown() });
    const result = await makeSession(deps).refresh("test-profile");

    expect(result.rotated).toBe(true);
    expect(psidtsValue(JSON.parse(readFileSync(jarPath("test-profile"), "utf-8")).cookies)).toBe(rotatedValue);
  });

  test("recovery rung propagates the refreshed PSIDTS value to disk", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const recoveredValue = `recovered-psidts-${Date.now()}`;
    const refresher = persistingRefresher(cookieStore, () => withPsidts(postNovFullJar(), recoveredValue));

    // Real RecoveryRung; fakes only at the L1/refresher seams (design.md D1).
    // L1 yields no mint (ineligible) so the ladder reaches the L3 browser
    // rung whose on-disk propagation this test pins; the classifier must
    // never run because L3 mints.
    const classify = mock(async () => "dead" as const);
    const recovery = new RecoveryRung({
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher,
      cookieStore,
      classifier: { classify },
      rearm: async (profile) => {
        const { cookies } = await cookieStore.load(profile);
        return { secure_1psid: "psid", secure_1psidts: psidtsValue(cookies) ?? null, cookies };
      },
      logger: makeLogger(),
    });

    const armed = await recovery.recover("test-profile");
    expect(armed.secure_1psidts).toBe(recoveredValue);
    expect(classify).not.toHaveBeenCalled();
    expect(psidtsValue(JSON.parse(readFileSync(jarPath("test-profile"), "utf-8")).cookies)).toBe(recoveredValue);
  });
});

describe("auth-regression: signed-out capture safety", () => {
  const anonymousJar = (): Cookie[] => [
    {
      name: "CONSENT",
      value: "YES",
      domain: ".google.com",
      path: "/",
      expires: Math.floor(Date.now() / 1000) + 86400,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    },
  ];

  test("no write on anonymous-cookie capture (gate never passes; no state read)", async () => {
    const driver = makeDriver(anonymousJar());
    const deps = makeSessionDeps({ driver });

    // timeoutMs keeps the gate poll short — the invariant is "no persist", fast-fail is fine.
    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 })).rejects.toThrow();
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(await new CookieStore().getJarMtime("test-profile")).toBeNull();
  });

  test("pre-existing jar is byte-unchanged on signed-out capture attempt", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const deps = makeSessionDeps({ cookieStore, driver: makeDriver(anonymousJar()) });
    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 })).rejects.toThrow();

    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
  });
});

describe("auth-regression: capture cancellation on browser close", () => {
  test("browser closed mid-poll preserves on-disk jar byte-for-byte and persists nothing", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const driver = makeDriver([]);
    driver.cookieList = mock(async () => {
      throw new PlaywrightCliError("cookie-list", 1, "Browser test-profile is not open");
    });

    const deps = makeSessionDeps({ cookieStore, driver });
    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 5_000 }))
      .rejects.toBeInstanceOf(LoginCancelledError);

    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
    expect(driver.closeSession).toHaveBeenCalledWith("test-profile");
  });
});

describe("auth-regression: capture gate routability (fix-7)", () => {
  // Cookie shape: PSID/PSIDTS exist only at the .youtube.com scope. Normal
  // persistent-profile shape (cookie-ablation-findings §2.1). A gate that
  // matches by name alone would let this through and persist a jar that the
  // own validator rejects.
  const youtubeOnlyNamed = (): Cookie[] => [
    cookie("__Secure-1PSID", "yt-psid", ".youtube.com"),
    cookie("__Secure-1PSIDTS", "yt-psidts", ".youtube.com"),
  ];

  test("youtube-scoped PSID/PSIDTS never satisfies the gate; existing jar byte-preserved", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const driver = makeDriver(youtubeOnlyNamed());
    const deps = makeSessionDeps({ cookieStore, driver });

    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 }))
      .rejects.toBeInstanceOf(LoginUnroutableError);

    // Gate never satisfied → state never read, save never called, jar untouched.
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
    expect(driver.closeSession).toHaveBeenCalledWith("test-profile");
  });

  test("backstop: gate passes but state-save payload is unroutable; no persist; existing jar byte-preserved", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    // Gate sees a routable pair (gemini.google.com scope). state-save snapshot
    // comes back with only .youtube.com-scoped PSID/PSIDTS — the same shape the
    // gate (today) accepts, but the validator hard-rejects.
    const routableForGate = postNovFullJar();
    const stateOnlyYoutube = youtubeOnlyNamed();

    const driver = makeDriver(routableForGate, stateOnlyYoutube);
    const deps = makeSessionDeps({ cookieStore, driver });

    await expect(makeSession(deps).captureLogin("test-profile"))
      .rejects.toBeInstanceOf(LoginUnroutableError);

    // state-save WAS read (gate passed) but save was NOT invoked.
    expect(driver.cookieListFromState).toHaveBeenCalledTimes(1);
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
    expect(driver.closeSession).toHaveBeenCalledWith("test-profile");
  });

  test("name-absent timeout: never saw PSID/PSIDTS → LoginTimeoutError (not unroutable)", async () => {
    // Confirms the deadline-error selection: never-saw-names stays the typed
    // timeout error; only saw-auth-cookie-but-gate-unsatisfied becomes
    // LoginUnroutableError (saw-any-of PSID/PSIDTS/OSID, ticket #44).
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const driver = makeDriver([cookie("SID", "s")]);
    const deps = makeSessionDeps({ cookieStore, driver });

    await expect(makeSession(deps).captureLogin("test-profile", { timeoutMs: 30 }))
      .rejects.toBeInstanceOf(LoginTimeoutError);

    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
  });
});

describe("auth-regression: capture gate policy alignment (spec #38, ticket #44 — reverses fix-7)", () => {
  // fix-7 (2026-08-18) accepted the risk that the gate demands a
  // gemini-routable PSID/PSIDTS pair. notebooklm-py #2534 showed Google
  // sign-in frequently does NOT mint a .google.com PSIDTS, so healthy
  // captures hung for the full budget and then failed. The gate now runs the
  // shared policy over the observed browser rows: accept ⇔ PSID routable ∧
  // OSID@gemini.google.com ∧ (PSIDTS routable ∨ secondary binding live).
  // T2 fixtures double as the observed-row shapes: the rows carry real
  // domains/expiries, exactly what the gate polls.

  test("binding-only capture (no PSIDTS anywhere) satisfies the gate, passes the backstop, and persists the full jar", async () => {
    // The observed rows ARE the state-save payload here (makeDriver offers
    // the same rows to both), so this drives gate → backstop → saveFullJar
    // end to end on ablation row 2's shape. bindingOnlyNoPsidtsJar fits the
    // capture path as-is (domains all pass the domain-only filter, expiries
    // far future), so no capture-specific fixture variant was needed.
    const cookieStore = new CookieStore();
    const jar = bindingOnlyNoPsidtsJar();
    const driver = makeDriver(jar);
    const deps = makeSessionDeps({ cookieStore, driver });

    await makeSession(deps).captureLogin("test-profile");

    expect(driver.cookieListFromState).toHaveBeenCalledTimes(1);
    const disk = JSON.parse(readFileSync(jarPath("test-profile"), "utf-8")).cookies as Cookie[];
    expect(disk.length).toBe(jar.length);
    expect(disk.some((c) => c.name.includes("PSIDTS"))).toBe(false);
    expect(disk.some((c) => c.name === "OSID" && c.domain === "gemini.google.com")).toBe(true);
    expect(disk.some((c) => c.name === "LSID" && c.domain === "accounts.google.com")).toBe(true);
  });

  test("OSID-less observed rows never satisfy the gate; OSID-naming guidance; jar byte-preserved", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    const driver = makeDriver(noOsidJar());
    const deps = makeSessionDeps({ cookieStore, driver });

    const err = await makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LoginUnroutableError);
    const message = (err as Error).message;
    expect(message).toContain("OSID");
    expect(message).toContain("gemini.google.com");
    expect(message).toContain("gemiterm auth");
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
  });

  test("__Secure-OSID substitution never satisfies the OSID requirement (D2/#48)", async () => {
    const cookieStore = new CookieStore();
    await cookieStore.saveFullJar("test-profile", postNovFullJar());
    const bytesBefore = readFileSync(jarPath("test-profile"), "utf-8");

    // Full jar otherwise: PSID/PSIDTS gemini-routable, binding live — only
    // the bare OSID row is replaced by __Secure-OSID. The gate must not pass.
    const rows = postNovFullJar()
      .filter((c) => c.name !== "OSID")
      .concat([cookie("__Secure-OSID", "secure-osid", "gemini.google.com")]);
    const driver = makeDriver(rows);
    const deps = makeSessionDeps({ cookieStore, driver });

    const err = await makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LoginUnroutableError);
    expect((err as Error).message).toContain("__Secure-OSID");
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(readFileSync(jarPath("test-profile"), "utf-8")).toBe(bytesBefore);
  });

  test("expired binding rows without PSIDTS never satisfy the gate; nothing persists", async () => {
    const driver = makeDriver(expiredBindingJar());
    const deps = makeSessionDeps({ cookieStore: new CookieStore(), driver });

    const err = await makeSession(deps).captureLogin("test-profile", { timeoutMs: 50 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LoginUnroutableError);
    const message = (err as Error).message;
    expect(message).toContain("__Secure-1PSIDTS");
    expect(message).toContain("binding");
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(await new CookieStore().getJarMtime("test-profile")).toBeNull();
  });
});