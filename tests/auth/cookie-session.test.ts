import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Cookie } from "../../src/core/types.ts";
import { CookieSession, createCookieSession, toSdkCookieConfig } from "../../src/auth/cookie-session.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { RotationCooldown } from "../../src/auth/rotation-cooldown.ts";
import { SessionKeepalive } from "../../src/auth/session-keepalive.ts";
import { GEMINI_APP_URL } from "../../src/auth/auth-constants.ts";
import { SessionValidationError, LoginCancelledError, LoginTimeoutError, LoginUnroutableError } from "../../src/core/errors.ts";
import { RotationRequestError } from "../../src/core/errors.ts";
import { CookieValidator } from "../../src/auth/cookie-validation.ts";
import { PlaywrightCliError } from "../../src/services/playwright-cli-driver.ts";

const TEST_DIR = join(tmpdir(), "gemiterm-test-facade");

let logs: string[] = [];
const origLog = console.log;

beforeEach(() => {
  process.env.GEMITERM_CONFIG_DIR = TEST_DIR;
  mkdirSync(TEST_DIR, { recursive: true });
  rmSync(join(TEST_DIR, "profiles"), { recursive: true, force: true });
  logs = [];
  console.log = ((...args: unknown[]) => { logs.push(args.map(String).join(" ")); }) as typeof console.log;
});

afterEach(() => {
  console.log = origLog;
  delete process.env.GEMITERM_CONFIG_DIR;
});

function cookie(name: string, value: string, domain = ".google.com", expires = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60): Cookie {
  return { name, value, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" };
}

// Tier-1-valid jars under the post-2026-11-20 policy (spec #38): PSID + SID +
// host-only OSID @ gemini.google.com, PSIDTS present. The 2-cookie pre-#38
// shape no longer arms (pinned below).
const GATE_JAR = [
  cookie("__Secure-1PSID", "psid"),
  cookie("__Secure-1PSIDTS", "ts"),
  cookie("SID", "sid"),
  cookie("OSID", "osid", "gemini.google.com"),
];

const FULL_JAR = [
  ...GATE_JAR,
  cookie("HSID", "hsid"),
  cookie("NID", "nid"),
  cookie("YT", "yt", ".youtube.com"),
  cookie("THIRD", "x", ".example.com"),
];

// PSID/PSIDTS at .youtube.com only — the persistent-profile sibling shape
// the new routable gate must reject (fix-7). Distinct value prefixes so
// backstop tests can spot if the wrong jar is passed to state-save.
const YOUTUBE_ONLY = [
  cookie("__Secure-1PSID", "yt-psid", ".youtube.com"),
  cookie("__Secure-1PSIDTS", "yt-psidts", ".youtube.com"),
];

function makeLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

function makeStore(jar: Cookie[], mtime: Date | null = new Date()) {
  return {
    load: mock(async () => ({ cookies: jar, snapshot: new Map() })),
    getJarMtime: mock(async () => mtime),
    saveFullJar: mock(async () => {}),
  };
}

function makeDriver(cookiesByPoll: Cookie[] = FULL_JAR, stateJar: Cookie[] = FULL_JAR, cookieListImpl?: () => Promise<Cookie[]>) {
  const cookieList = cookieListImpl
    ? mock(cookieListImpl)
    : mock(async () => cookiesByPoll);
  return {
    openHeaded: mock(async () => {}),
    openHeadless: mock(async () => {}),
    cookieList,
    cookieListFromState: mock(async () => stateJar),
    closeSession: mock(async () => {}),
  };
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  const deps = {
    cookieStore: makeStore(GATE_JAR),
    validator: new CookieValidator({ logger: makeLogger() as never }),
    refresher: { rotatePsidts: mock(async () => ({ rotated: false })) },
    rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
    cooldown: new RotationCooldown(),
    classifier: {
      classify: mock(async () => "live" as const),
      classifyDetailed: mock(async () => ({ state: "live" as const, chatCount: 1 })),
    },
    recovery: { recover: mock(async () => ({ secure_1psid: "psid", secure_1psidts: "ts", cookies: GATE_JAR })) },
    logger: makeLogger(),
    spawnRefreshRunner: mock(() => {}),
    listProfiles: mock(async () => ["p"]),
    conversationLookup: { profileHasConversation: mock(async () => false) },
    driver: makeDriver(),
    pollIntervalMs: 5,
  };
  return { ...deps, ...overrides };
}

function makeSession(deps: ReturnType<typeof makeDeps>): CookieSession {
  return new CookieSession(deps as never);
}

describe("CookieSession.ensureSession", () => {
  test("fresh jar arms from disk with zero network/browser work", async () => {
    const deps = makeDeps();
    const session = makeSession(deps);

    const armed = await session.ensureSession("p");

    expect(armed.secure_1psid).toBe("psid");
    expect(armed.secure_1psidts).toBe("ts");
    expect(deps.spawnRefreshRunner).not.toHaveBeenCalled();
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(deps.classifier.classify).not.toHaveBeenCalled();
    expect(deps.driver.openHeaded).not.toHaveBeenCalled();
    expect(deps.driver.openHeadless).not.toHaveBeenCalled();
  });

  test("stale jar arms immediately and spawns the detached runner exactly once", async () => {
    const stale = new Date(Date.now() - 60 * 60 * 1000);
    const deps = makeDeps({ cookieStore: makeStore(GATE_JAR, stale) });
    const session = makeSession(deps);

    const armed = await session.ensureSession("p");

    expect(armed.secure_1psid).toBe("psid");
    expect(deps.spawnRefreshRunner).toHaveBeenCalledTimes(1);
    expect(deps.spawnRefreshRunner).toHaveBeenCalledWith("p");
  });

  test("repeated stale arms within one process spawn the runner only once per profile", async () => {
    const stale = new Date(Date.now() - 60 * 60 * 1000);
    const deps = makeDeps({ cookieStore: makeStore(GATE_JAR, stale) });
    const session = makeSession(deps);

    await session.ensureSession("p");
    await session.ensureSession("p");
    await session.ensureSession("p");

    expect(deps.spawnRefreshRunner).toHaveBeenCalledTimes(1);
  });

  test("legacy pre-#38 2-cookie jar (no SID/OSID) now rejects with the typed validation error", async () => {
    // Deliberate re-pin (spec #38, ticket #41): the historical 2-cookie jar
    // armed under the old name-only contract; SID + OSID are tier-1 now.
    const deps = makeDeps({ cookieStore: makeStore([cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", "ts")]) });
    const session = makeSession(deps);
    await expect(session.ensureSession("p")).rejects.toBeInstanceOf(SessionValidationError);
  });

  test("invalid jar rejects with the typed validation error", async () => {
    const deps = makeDeps({ cookieStore: makeStore([cookie("SID", "s")]) });
    const session = makeSession(deps);
    await expect(session.ensureSession("p")).rejects.toBeInstanceOf(SessionValidationError);
  });

  test("arms with the google.com-scoped SDK cookies when the jar also has youtube.com duplicates", async () => {
    const multiScope = [
      cookie("__Secure-1PSIDTS", "yt-ts", ".youtube.com"),
      cookie("__Secure-1PSID", "yt-psid", ".youtube.com"),
      cookie("__Secure-1PSID", "g-psid", ".google.com"),
      cookie("__Secure-1PSIDTS", "g-ts", ".google.com"),
      cookie("SID", "g-sid", ".google.com"),
      cookie("OSID", "g-osid", "gemini.google.com"),
    ];
    const deps = makeDeps({ cookieStore: makeStore(multiScope) });
    const session = makeSession(deps);

    const armed = await session.ensureSession("p");

    expect(armed.secure_1psid).toBe("g-psid");
    expect(armed.secure_1psidts).toBe("g-ts");
  });
});

describe("toSdkCookieConfig", () => {
  test("selects the routable PSID/PSIDTS and hands over the full routable row set", () => {
    const ytTs = cookie("__Secure-1PSIDTS", "yt-ts", ".youtube.com");
    const ytPsid = cookie("__Secure-1PSID", "yt-psid", ".youtube.com");
    const gPsid = cookie("__Secure-1PSID", "g-psid", ".google.com");
    const gTs = cookie("__Secure-1PSIDTS", "g-ts", ".google.com");
    const gSid = cookie("SID", "g-sid", ".google.com");
    const osid = cookie("OSID", "g-osid", "gemini.google.com");
    const third = cookie("THIRD", "x", ".example.com");
    const jar = [ytTs, ytPsid, gPsid, gTs, gSid, osid, third];

    expect(toSdkCookieConfig(jar)).toEqual({
      secure1psid: "g-psid",
      secure1psidts: "g-ts",
      // Every gemini-routable row in jar order — the classifier's header set —
      // with the youtube-scoped and off-domain rows excluded.
      routableCookies: [gPsid, gTs, gSid, osid],
    });
  });

  test("falls back to any name match when nothing is routable; the routed row set is then empty", () => {
    const jar = [cookie("__Secure-1PSID", "x", ".example.com")];
    expect(toSdkCookieConfig(jar)).toEqual({
      secure1psid: "x",
      secure1psidts: null,
      routableCookies: [],
    });
  });

  test("PSIDTS-less binding-live jar wires the binding rows with a null psidts key", () => {
    const jar = [
      cookie("__Secure-1PSID", "p", ".google.com"),
      cookie("SID", "s", ".google.com"),
      cookie("OSID", "o", "gemini.google.com"),
      cookie("LSID", "l", "accounts.google.com"),
    ];
    const config = toSdkCookieConfig(jar);
    expect(config.secure1psidts).toBeNull();
    expect(config.routableCookies.map((c) => c.name)).toEqual(["__Secure-1PSID", "SID", "OSID"]);
  });
});

describe("CookieSession.captureLogin", () => {
  test("gate is not payload: persists the full domain-filtered jar", async () => {
    const deps = makeDeps();
    const session = makeSession(deps);

    const result = await session.captureLogin("p");

    expect(deps.driver.openHeaded).toHaveBeenCalledWith(GEMINI_APP_URL, "p", "p");
    expect(deps.cookieStore.saveFullJar).toHaveBeenCalledTimes(1);
    const [profile, saved] = deps.cookieStore.saveFullJar.mock.calls[0] as [string, Cookie[]];
    expect(profile).toBe("p");
    const names = saved.map((c) => c.name);
    expect(names).toContain("SID");
    expect(names).toContain("HSID");
    expect(names).toContain("NID");
    expect(names).toContain("YT");
    expect(names).not.toContain("THIRD");
    expect(result.cookies.length).toBe(saved.length);
    expect(logs.join("\n")).toContain("Authentication successful");
    expect(logs.join("\n")).toContain(`${saved.length} cookies`);
    expect(logs.join("\n")).toContain("Session expires");
    expect(deps.driver.closeSession).toHaveBeenCalledWith("p");
  });

  test("notification prints without blocking", async () => {
    const deps = makeDeps();
    const session = makeSession(deps);
    await session.captureLogin("p");
    const out = logs.join("\n");
    expect(out).toContain("Opening headed browser");
    expect(out).toContain(GEMINI_APP_URL);
    expect(out).toContain("auto-detect");
    expect(deps.driver.openHeaded).toHaveBeenCalledTimes(1);
  });

  test("timeout closes the browser and rejects with the typed timeout error", async () => {
    const deps = makeDeps({ driver: makeDriver([cookie("SID", "s")], FULL_JAR) });
    const session = makeSession(deps);

    await expect(session.captureLogin("p", { timeoutMs: 30 })).rejects.toBeInstanceOf(LoginTimeoutError);

    expect(deps.driver.closeSession).toHaveBeenCalledWith("p");
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
  });

  test("youtube-only PSID/PSIDTS times out as LoginUnroutableError, never persists", async () => {
    // PSID/PSIDTS exist by name but only at .youtube.com — a persistent profile's
    // pre-existing sibling shape. Name-only gates let this through; the
    // routable gate must not.
    const driver = makeDriver(YOUTUBE_ONLY);
    const deps = makeDeps({ driver, pollIntervalMs: 1 });
    const session = makeSession(deps);

    const promise = session.captureLogin("p", { timeoutMs: 30 });
    await expect(promise).rejects.toBeInstanceOf(LoginUnroutableError);

    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
    expect(driver.closeSession).toHaveBeenCalledWith("p");
  });

  test("routable gate passes; backstop rejects unroutable state-save as LoginUnroutableError, never persists", async () => {
    // Gate observes a .google.com-routable pair. state-save returns a jar
    // where the PSID/PSIDTS sit only at .youtube.com — the validator catches
    // it, the backstop rejects, the pre-existing jar is not overwritten.
    const driver = makeDriver(FULL_JAR, YOUTUBE_ONLY);
    const deps = makeDeps({ driver });
    const session = makeSession(deps);

    await expect(session.captureLogin("p")).rejects.toBeInstanceOf(LoginUnroutableError);

    expect(driver.cookieListFromState).toHaveBeenCalledTimes(1);
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
    expect(driver.closeSession).toHaveBeenCalledWith("p");
  });

  test("renew mode prints renewal text", async () => {
    const deps = makeDeps();
    const session = makeSession(deps);
    await session.captureLogin("p", { mode: "renew" });
    const out = logs.join("\n");
    expect(out).toContain("Renewal successful");
    expect(out).not.toContain("Authentication successful");
  });

  test("browser closed mid-poll rejects with LoginCancelledError, closes once, persists nothing, and logs once", async () => {
    const closedErr = new PlaywrightCliError("cookie-list", 1, "Browser p is not open");
    const cookieListImpl = mock(async () => {
      throw closedErr;
    });
    const logger = makeLogger();
    const driver = makeDriver(FULL_JAR, FULL_JAR, cookieListImpl);
    const deps = makeDeps({ driver, logger, pollIntervalMs: 1 });
    const session = makeSession(deps);

    await expect(session.captureLogin("p", { timeoutMs: 5_000 })).rejects.toBeInstanceOf(LoginCancelledError);

    expect(driver.closeSession).toHaveBeenCalledTimes(1);
    expect(driver.closeSession).toHaveBeenCalledWith("p");
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();

    const infoMessages = logger.info.mock.calls.map((c) => String(c[0])).join("\n");
    expect(infoMessages).toContain("Gate poll cancelled");

    const debugMessages = logger.debug.mock.calls.map((c) => String(c[0])).join("\n");
    expect(debugMessages).not.toContain("Gate poll failed");
  });

  test("transient cookieList errors still poll until timeout", async () => {
    const transientErr = new PlaywrightCliError("cookie-list", 1, "network blip");
    const driver = makeDriver([cookie("SID", "s")], FULL_JAR, mock(async () => {
      throw transientErr;
    }));
    const logger = makeLogger();
    const deps = makeDeps({ driver, logger, pollIntervalMs: 1 });
    const session = makeSession(deps);

    await expect(session.captureLogin("p", { timeoutMs: 30 })).rejects.toBeInstanceOf(LoginTimeoutError);

    const debugMessages = logger.debug.mock.calls.map((c) => String(c[0])).join("\n");
    expect(debugMessages).toContain("Gate poll failed");
    expect(driver.closeSession).toHaveBeenCalledWith("p");
  });
});

describe("CookieSession.captureLogin gate policy (spec #38, ticket #44)", () => {
  // The gate observes RAW browser rows every poll (domains/expiries included),
  // so the shared policy's OSID-domain check and binding-liveness check apply
  // to the poll rows directly. Matrix (spec #38 / ticket #44):
  //   accept ⇔ PSID routable ∧ OSID@gemini.google.com ∧ (PSIDTS routable ∨ binding live)
  const live = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
  const expired = Math.floor(Date.now() / 1000) - 60 * 60;

  // The #2534 shape: Google sign-in frequently does NOT mint a .google.com
  // (or any-scope) PSIDTS. PSID routable + OSID@gemini + live secondary
  // binding, no PSIDTS row anywhere. Mirrors fixtures'
  // bindingOnlyNoPsidtsJar (SID included: the backstop requires it).
  const bindingOnlyRows = (): Cookie[] => [
    cookie("__Secure-1PSID", "psid"),
    cookie("SID", "sid"),
    cookie("OSID", "osid", "gemini.google.com"),
    cookie("APISID", "apisid"),
    cookie("SAPISID", "sapisid"),
    cookie("LSID", "lsid", "accounts.google.com"),
  ];

  test("routable PSID + OSID + routable PSIDTS accepts (today's happy path unchanged)", async () => {
    const driver = makeDriver(GATE_JAR, GATE_JAR);
    const deps = makeDeps({ driver });
    const session = makeSession(deps);

    const result = await session.captureLogin("p");

    expect(deps.cookieStore.saveFullJar).toHaveBeenCalledTimes(1);
    expect(result.cookies.length).toBe(GATE_JAR.length);
    expect(result.expiresAt).not.toBeNull();
  });

  test("no PSIDTS anywhere + live binding rows accepts and persists (#2534 shape)", async () => {
    // fix-7 required a gemini-routable PSIDTS pair, so this healthy capture
    // hung for the whole budget and then failed. The binding (OSID here)
    // waives PSIDTS per the shared policy.
    const driver = makeDriver(bindingOnlyRows(), bindingOnlyRows());
    const deps = makeDeps({ driver });
    const session = makeSession(deps);

    const result = await session.captureLogin("p");

    expect(deps.cookieStore.saveFullJar).toHaveBeenCalledTimes(1);
    const [, saved] = deps.cookieStore.saveFullJar.mock.calls[0] as [string, Cookie[]];
    expect(saved.map((c) => c.name)).toContain("__Secure-1PSID");
    expect(saved.map((c) => c.name)).toContain("OSID");
    expect(saved.some((c) => c.name.includes("PSIDTS"))).toBe(false);
    expect(result.cookies.length).toBe(saved.length);
    expect(result.expiresAt).toBeNull();
    expect(logs.join("\n")).toContain("Authentication successful");
  });

  test("expired PSIDTS rows still accept while the binding is live (waiver is on liveness)", async () => {
    const rows = [
      cookie("__Secure-1PSID", "psid"),
      cookie("__Secure-1PSIDTS", "ts", ".google.com", expired),
      cookie("SID", "sid"),
      cookie("OSID", "osid", "gemini.google.com"),
      cookie("APISID", "apisid"),
      cookie("SAPISID", "sapisid"),
      cookie("LSID", "lsid", "accounts.google.com"),
    ];
    const driver = makeDriver(rows, rows);
    const deps = makeDeps({ driver });
    const session = makeSession(deps);

    await session.captureLogin("p");

    expect(deps.cookieStore.saveFullJar).toHaveBeenCalledTimes(1);
  });

  test("no OSID anywhere never satisfies the gate: OSID-naming guidance, nothing persisted", async () => {
    // PSID/PSIDTS both gemini-routable, binding rows present — but bare
    // host-only OSID is tier-1 (2026-11-20) and its absence cannot be waived.
    const rows = [
      cookie("__Secure-1PSID", "psid"),
      cookie("__Secure-1PSIDTS", "ts"),
      cookie("SID", "sid"),
      cookie("APISID", "apisid"),
      cookie("SAPISID", "sapisid"),
      cookie("LSID", "lsid", "accounts.google.com"),
    ];
    const driver = makeDriver(rows, rows);
    const deps = makeDeps({ driver, pollIntervalMs: 1 });
    const session = makeSession(deps);

    const err = await session.captureLogin("p", { timeoutMs: 40 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LoginUnroutableError);
    const message = (err as Error).message;
    expect(message).toContain("OSID");
    expect(message).toContain("gemini.google.com");
    expect(message).toContain("gemiterm auth");
    expect(driver.cookieListFromState).not.toHaveBeenCalled();
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
    expect(driver.closeSession).toHaveBeenCalledWith("p");
  });

  test("__Secure-OSID alone does not satisfy the OSID requirement (D2/#48)", async () => {
    const rows = [cookie("__Secure-OSID", "so", "gemini.google.com")];
    const driver = makeDriver(rows, rows);
    const deps = makeDeps({ driver, pollIntervalMs: 1 });
    const session = makeSession(deps);

    await expect(session.captureLogin("p", { timeoutMs: 40 })).rejects.toBeInstanceOf(LoginTimeoutError);

    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
  });

  test("expired binding rows + no PSIDTS never satisfy the gate: PSIDTS-naming guidance", async () => {
    // The PSIDTS waiver requires LIVE binding rows; expired ones do not count
    // (policy row: PSIDTS required when binding incomplete or expired).
    // Identity rows stay live so binding expiry is the only failure cause
    // (mirrors fixtures' expiredBindingJar).
    const rows = [
      cookie("__Secure-1PSID", "psid"),
      cookie("SID", "sid"),
      cookie("OSID", "osid", "gemini.google.com", expired),
      cookie("APISID", "apisid", ".google.com", expired),
      cookie("SAPISID", "sapisid", ".google.com", expired),
      cookie("LSID", "lsid", "accounts.google.com", expired),
    ];
    const driver = makeDriver(rows, rows);
    const deps = makeDeps({ driver, pollIntervalMs: 1 });
    const session = makeSession(deps);

    const err = await session.captureLogin("p", { timeoutMs: 40 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LoginUnroutableError);
    const message = (err as Error).message;
    expect(message).toContain("__Secure-1PSIDTS");
    expect(message).toContain("binding");
    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
  });

  test("anonymous-only polls keep the typed LoginTimeoutError path", async () => {
    const rows = [cookie("CONSENT", "yes")];
    const driver = makeDriver(rows, rows);
    const deps = makeDeps({ driver, pollIntervalMs: 1 });
    const session = makeSession(deps);

    await expect(session.captureLogin("p", { timeoutMs: 40 })).rejects.toBeInstanceOf(LoginTimeoutError);

    expect(deps.cookieStore.saveFullJar).not.toHaveBeenCalled();
  });
});

describe("CookieSession delegation", () => {
  test("probe delegates to the classifier", async () => {
    const deps = makeDeps({ classifier: { classify: mock(async () => "phantom" as const) } });
    const session = makeSession(deps);
    expect(await session.probe("p")).toBe("phantom");
    expect(deps.classifier.classify).toHaveBeenCalledWith("p");
  });

  test("probeDetailed delegates to the classifier", async () => {
    const deps = makeDeps({
      classifier: {
        classify: mock(async () => "phantom" as const),
        classifyDetailed: mock(async () => ({ state: "phantom" as const, chatCount: 0 })),
      },
    });
    const session = makeSession(deps);
    expect(await session.probeDetailed("p")).toEqual({ state: "phantom", chatCount: 0 });
    expect(deps.classifier.classifyDetailed).toHaveBeenCalledWith("p");
  });

  test("refresh falls back to the browser rung with the on-disk PSIDTS baseline when L1 fails", async () => {
    const rotatePsidts = mock(async (_p: string, baseline: string | null) => {
      expect(baseline).toBe("ts");
      return { rotated: true };
    });
    const deps = makeDeps({ refresher: { rotatePsidts } });
    const session = makeSession(deps);
    const result = await session.refresh("p");
    expect(result.rotated).toBe(true);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).toHaveBeenCalledTimes(1);
  });

  test("refresh mints via L1 first; the browser rung is never touched and the cooldown records (decision D1)", async () => {
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const deps = makeDeps({
      refresher: { rotatePsidts },
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
    });
    const session = makeSession(deps);

    const result = await session.refresh("p");

    expect(result.rotated).toBe(true);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).not.toHaveBeenCalled();
    // Cooldown recorded by the L1 mint: an immediate second refresh is suppressed.
    const suppressed = await session.refresh("p");
    expect(suppressed.rotated).toBe(false);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["withheld", { rotated: false, withheld: true }],
    ["definitive (401)", { rotated: false, definitive: true }],
    ["error", { rotated: false, error: new RotationRequestError("POST failed") }],
  ])("refresh falls back to the browser rung on L1 %s", async (_label, l1) => {
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const deps = makeDeps({ refresher: { rotatePsidts }, rotationClient: { rotate: mock(async () => l1) } });
    const session = makeSession(deps);

    const result = await session.refresh("p");

    expect(result.rotated).toBe(true);
    expect(rotatePsidts).toHaveBeenCalledTimes(1);
  });

  test("refresh on an L1 rateLimited/inFlight guard resolves { rotated: false } without a browser", async () => {
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const deps = makeDeps({
      refresher: { rotatePsidts },
      rotationClient: { rotate: mock(async () => ({ rotated: false, rateLimited: true })) },
    });
    const session = makeSession(deps);

    const result = await session.refresh("p");

    expect(result).toEqual({ rotated: false });
    expect(rotatePsidts).not.toHaveBeenCalled();
  });

  test("activeProfiles keeps only live profiles", async () => {
    const classify = mock(async (name: string) => (name === "a" ? "live" : name === "b" ? "phantom" : "dead") as "live" | "phantom" | "dead");
    const deps = makeDeps({
      listProfiles: mock(async () => ["a", "b", "c"]),
      classifier: { classify },
    });
    const session = makeSession(deps);
    expect(await session.activeProfiles()).toEqual(["a"]);
  });

  test("findProfileForConversation resolves the owning profile or null", async () => {
    const profileHasConversation = mock(async (profile: string, _cid: string) => profile === "a");
    const deps = makeDeps({
      listProfiles: mock(async () => ["a", "b"]),
      conversationLookup: { profileHasConversation },
    });
    const session = makeSession(deps);
    expect(await session.findProfileForConversation("cid-1")).toBe("a");
    expect(profileHasConversation).toHaveBeenCalledWith("a", "cid-1");

    const none = makeDeps({
      listProfiles: mock(async () => ["a"]),
      conversationLookup: { profileHasConversation: mock(async () => false) },
    });
    expect(await makeSession(none).findProfileForConversation("cid-2")).toBeNull();
  });

  test("recovery rung is exposed for fix-2 wiring", async () => {
    const deps = makeDeps();
    const session = makeSession(deps);
    expect(typeof session.recover).toBe("function");
  });
});

describe("createCookieSession factory", () => {
  test(
    "wires real collaborators; probe path loads jar and delegates to the probe client",
    // This test drives the classifier's default fetch against the live app
    // host several times (~1MB pages); bun's 5s default per-test budget is
    // too tight when upstream latency spikes (pre-existing flake, 2026-12-05).
    async () => {
    const jar = [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", "ts")];
    const dir = join(TEST_DIR, "profiles", "facade-p");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "storage_state.json"), JSON.stringify({ cookies: jar }), "utf-8");

    const listChats = mock(async (options?: { limit?: number }) =>
      options?.limit === 1 ? [{ id: "c1" }] : [{ id: "c1" }, { id: "c2" }],
    );
    const logger = makeLogger();
    const session = createCookieSession({
      logger: logger as never,
      cookieStore: new CookieStore(),
      listProfiles: async () => ["facade-p"],
      spawnRefreshRunner: () => {},
      createProbeClient: (config) => {
        expect(config.secure1psid).toBe("psid");
        expect(config.secure1psidts).toBe("ts");
        return { listChats };
      },
    });

    expect(await session.probe("facade-p")).toBe("live");
    expect(await session.probeDetailed("facade-p")).toEqual({ state: "live", chatCount: 2 });
    expect(await session.activeProfiles()).toEqual(["facade-p"]);
    expect(await session.findProfileForConversation("c1")).toBe("facade-p");
    expect(await session.findProfileForConversation("missing")).toBeNull();
    expect(listChats).toHaveBeenCalled();
    },
    30_000,
  );
});

describe("CookieSession.createKeepalive (fix-3b, L1-first)", () => {
  test("factory wires the facade's shared rotation client, browser refresher, and cooldown (both directions)", async () => {
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const deps = makeDeps({
      refresher: { rotatePsidts },
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
    });
    const session = makeSession(deps);

    const keepalive = session.createKeepalive("p");
    expect(typeof keepalive.start).toBe("function");
    expect(typeof keepalive.stop).toBe("function");

    // The keepalive tick drives the SAME rotation client the facade's
    // refresh() uses (shared instance), and never the browser rung on a mint.
    await keepalive.tick();
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).not.toHaveBeenCalled();

    // The keepalive's mint records the shared cooldown → manual refresh is suppressed.
    const suppressed = await session.refresh("p");
    expect(suppressed.rotated).toBe(false);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).not.toHaveBeenCalled();
  });
});

describe("shared rotation floor (fix-3b)", () => {
  test("manual refresh 30s after a keepalive rotation resolves { rotated: false } without touching either rung", async () => {
    let time = 0;
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const logger = makeLogger();
    const deps = makeDeps({
      refresher: { rotatePsidts },
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
      cooldown: new RotationCooldown({ now: () => time }),
      logger,
    });
    const session = makeSession(deps);

    const keepalive = new SessionKeepalive("p", {
      cookieStore: deps.cookieStore,
      rotationClient: deps.rotationClient,
      refresher: deps.refresher,
      cooldown: deps.cooldown,
      logger,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });
    await keepalive.tick();
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);

    time += 30_000;
    const result = await session.refresh("p");

    expect(result).toEqual({ rotated: false });
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).toHaveBeenCalledTimes(0);
    const debugMessages = logger.debug.mock.calls.map((c) => String(c[0])).join("\n");
    expect(debugMessages).toContain("suppressed");
  });

  test("keepalive tick 30s after a manual rotation skips both rungs and reschedules", async () => {
    let time = 0;
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const logger = makeLogger();
    const deps = makeDeps({
      refresher: { rotatePsidts },
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
      cooldown: new RotationCooldown({ now: () => time }),
      logger,
    });
    const session = makeSession(deps);

    const result = await session.refresh("p");
    expect(result.rotated).toBe(true);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).not.toHaveBeenCalled();

    const keepalive = new SessionKeepalive("p", {
      cookieStore: deps.cookieStore,
      rotationClient: deps.rotationClient,
      refresher: deps.refresher,
      cooldown: deps.cooldown,
      logger,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });
    time += 30_000;
    await keepalive.tick();

    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(rotatePsidts).not.toHaveBeenCalled();
    const debugMessages = logger.debug.mock.calls.map((c) => String(c[0])).join("\n");
    expect(debugMessages).toContain("suppressed");
  });

  test("manual refresh after the floor window expires rotates normally (L1 again)", async () => {
    let time = 0;
    const deps = makeDeps({
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
      cooldown: new RotationCooldown({ now: () => time }),
    });
    const session = makeSession(deps);

    await session.refresh("p");
    time += 60_000;
    const result = await session.refresh("p");

    expect(result.rotated).toBe(true);
    expect(deps.rotationClient.rotate).toHaveBeenCalledTimes(2);
    expect(deps.refresher.rotatePsidts).not.toHaveBeenCalled();
  });
});
