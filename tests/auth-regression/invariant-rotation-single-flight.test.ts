// Invariant: single-flight detached rotation + de-raced recovery (fix-
// rotation-dead-end) + the T5 verdict ladder (ticket #43): recovery runs
// L1 HTTP RotateCookies → L3 browser rotation → classifier verdict, and the
// fatal signed-out verdict exists ONLY on a confirming `dead` classification.
// Drives the real lock file, the real spawn gate, and the real CookieSession
// recovery seam against on-disk truth. The detached runner is simulated by a
// side-write of a rotated jar, per the suite convention.
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { join } from "node:path";
import { existsSync, utimesSync } from "node:fs";
import type { Cookie } from "../../src/core/types.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { makeRunnerLock } from "../../src/auth/refresh-runner-lock.ts";
import { spawnDetachedRefreshRunner, runRefresh } from "../../src/auth/refresh-runner.ts";
import { RecoveryRung } from "../../src/auth/recovery.ts";
import { BrowserRefresher } from "../../src/auth/browser-refresher.ts";
import { postNovFullJar } from "./fixtures.ts";
import { TEST_DIR, setupIsolation, teardownIsolation, makeSessionDeps, makeSession, makeDriver, psidtsValue, withPsidts, makeLogger } from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

const lockPath = (profile: string) => join(TEST_DIR, "profiles", profile, "refresh-runner.lock");

const STALE_MTIME = () => new Date(Date.now() - 45 * 60 * 1000);

describe("auth-regression: rotation single-flight lock", () => {
  test("acquire is exclusive until release, then acquirable again", async () => {
    const lock = makeRunnerLock();

    expect(await lock.tryAcquire("p")).toBe(true);
    expect(await lock.tryAcquire("p")).toBe(false);
    await lock.release("p");
    expect(await lock.tryAcquire("p")).toBe(true);
  });

  test("a lock older than the stale window is swept and reacquired", async () => {
    const lock = makeRunnerLock();
    expect(await lock.tryAcquire("p")).toBe(true);

    // simulate a crashed runner: the held lock's mtime is 5 minutes old
    const stale = new Date(Date.now() - 5 * 60 * 1000);
    utimesSync(lockPath("p"), stale, stale);

    expect(await lock.tryAcquire("p")).toBe(true);
  });
});

describe("auth-regression: spawn gate", () => {
  test("second process's spawn is skipped while the first holds the lock", async () => {
    let spawnCalls = 0;
    const spawn = () => {
      spawnCalls++;
      return { exited: Promise.resolve(0) };
    };

    await spawnDetachedRefreshRunner("gate", { openLogFd: () => 1, spawn });
    expect(spawnCalls).toBe(1);
    expect(existsSync(lockPath("gate"))).toBe(true);

    await spawnDetachedRefreshRunner("gate", { openLogFd: () => 1, spawn });
    expect(spawnCalls).toBe(1);
  });
});

// T7 (ticket #45): the runner child is L1-first now, and its lock lifecycle
// must be identical on every rung outcome — the parent's spawn gate depends
// on the child's finally-release whether the refresh minted via HTTP or fell
// back to the browser rung.
describe("auth-regression: runner lock lifecycle with L1-first runRefresh", () => {
  test("an L1-mint run releases the lock so the next spawn gate re-arms", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const lock = makeRunnerLock();
    expect(await lock.tryAcquire("p")).toBe(true);

    await runRefresh("p", {
      rotationClient: { rotate: mock(async () => ({ rotated: true, minted: [] })) },
      refresher: { rotatePsidts: mock(async () => { throw new Error("browser rung must not run after an L1 mint"); }) },
      cookieStore: store,
      logger: makeLogger() as never,
    });

    expect(existsSync(lockPath("p"))).toBe(false);
    expect(await lock.tryAcquire("p")).toBe(true);
  });

  test("an L1-failure run that falls back to the browser releases the lock too", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const lock = makeRunnerLock();
    expect(await lock.tryAcquire("p")).toBe(true);

    await runRefresh("p", {
      rotationClient: { rotate: mock(async () => ({ rotated: false, withheld: true })) },
      refresher: { rotatePsidts: mock(async () => ({ rotated: true })) },
      cookieStore: store,
      logger: makeLogger() as never,
    });

    expect(existsSync(lockPath("p"))).toBe(false);
    expect(await lock.tryAcquire("p")).toBe(true);
  });

  test("a crashed-browser run (L3 throws) still releases the lock", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const lock = makeRunnerLock();
    expect(await lock.tryAcquire("p")).toBe(true);

    await runRefresh("p", {
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher: { rotatePsidts: mock(async () => { throw new Error("browser exploded"); }) },
      cookieStore: store,
      logger: makeLogger() as never,
    });

    expect(existsSync(lockPath("p"))).toBe(false);
    expect(await lock.tryAcquire("p")).toBe(true);
  });
});

describe("auth-regression: recovery de-race", () => {
  test("recover awaits the in-flight rotation and re-arms without the recovery rung", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());
    const recovery = { recover: mock(async () => { throw new Error("recovery rung must not run"); }) };
    const deps = makeSessionDeps({
      cookieStore: {
        load: (p: string) => store.load(p),
        saveFullJar: (p: string, c: Cookie[]) => store.saveFullJar(p, c),
        getJarMtime: async () => STALE_MTIME(),
      },
      recovery,
      rotationWaitMs: 5_000,
    });
    const session = makeSession(deps);
    await session.ensureSession("p");
    expect(session.rotationInFlight("p")).toBe(true);

    const rotated = `recovered-${Date.now()}`;
    const timer = setTimeout(async () => {
      await store.saveFullJar("p", withPsidts(postNovFullJar(), rotated));
    }, 20);

    const armed = await session.recover("p");
    clearTimeout(timer);

    expect(psidtsValue(armed.cookies)).toBe(rotated);
    expect(recovery.recover).not.toHaveBeenCalled();
    expect(session.rotationInFlight("p")).toBe(false);
  });

  test("recover falls through to the rung when no rotation lands", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());
    const recovery = { recover: mock(async () => ({ secure_1psid: "psid", secure_1psidts: "rung-ts", cookies: postNovFullJar() })) };
    const deps = makeSessionDeps({
      cookieStore: {
        load: (p: string) => store.load(p),
        saveFullJar: (p: string, c: Cookie[]) => store.saveFullJar(p, c),
        getJarMtime: async () => STALE_MTIME(),
      },
      recovery,
      rotationWaitMs: 20,
    });
    const session = makeSession(deps);
    await session.ensureSession("p");

    const armed = await session.recover("p");

    expect(recovery.recover).toHaveBeenCalledTimes(1);
    expect(armed.secure_1psidts).toBe("rung-ts");
  });

  test("recover passthrough when no rotation was ever armed", async () => {
    const recovery = { recover: mock(async () => ({ secure_1psid: "psid", secure_1psidts: "rung-ts", cookies: postNovFullJar() })) };
    const session = makeSession(makeSessionDeps({ recovery }));

    const armed = await session.recover("p");

    expect(recovery.recover).toHaveBeenCalledWith("p");
    expect(armed.secure_1psidts).toBe("rung-ts");
  });
});

describe("auth-regression: recovery session name + wait ceiling", () => {
  test("RecoveryRung rotates under recover-<profile>, never the runner's session", async () => {
    // One jar, generated once: the load fake serves it and the assertion reads
    // it, so the Date.now()-derived psidts suffix cannot tick between
    // recover()-time and assert-time (CI flake, run 32223428823).
    const jar = postNovFullJar();
    const rotatePsidts = mock(async () => ({ rotated: true }));
    const rung = new RecoveryRung({
      // L1 yields no mint (ineligible) so the ladder reaches the L3 browser
      // rung whose session-name contract this test pins.
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher: { rotatePsidts },
      cookieStore: { load: mock(async () => ({ cookies: jar })) },
      classifier: { classify: mock(async () => "dead" as const) },
      rearm: mock(async () => ({ secure_1psid: "psid", secure_1psidts: "ts", cookies: postNovFullJar() })),
      logger: makeLogger() as never,
    });

    await rung.recover("p");

    expect(rotatePsidts).toHaveBeenCalledWith("p", psidtsValue(jar) ?? null, undefined, "recover-p");
    expect(JSON.stringify(rotatePsidts.mock.calls[0])).not.toContain("refresh-p");
  });

  test("the default rotation wait covers the 60s rotate budget", async () => {
    const session = makeSession(makeSessionDeps());
    const waitMs = (session as unknown as { rotationWaitMs: number }).rotationWaitMs;
    expect(waitMs).toBeGreaterThanOrEqual(75_000);
  });

  test("a confirmed dead verdict names the signed-out-server-side condition", async () => {
    // T5 (ticket #43): the string is now classifier-gated. The old message
    // ("Could not rotate __Secure-1PSIDTS ... (no change from baseline within
    // the rotate budget) - the browser session appears signed out server-side")
    // inferred sign-out from rotation failure alone; the new one fires only
    // after the live session check confirms `dead`.
    const rung = new RecoveryRung({
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher: { rotatePsidts: mock(async () => ({ rotated: false })) },
      cookieStore: { load: mock(async () => ({ cookies: postNovFullJar() })) },
      classifier: { classify: mock(async () => "dead" as const) },
      rearm: mock(async () => { throw new Error("unreachable"); }),
      logger: makeLogger() as never,
    });

    await expect(rung.recover("p")).rejects.toThrow(/confirmed signed out server-side by the live session check/);
    await expect(rung.recover("p")).rejects.toThrow(/Run 'gemiterm auth' to re-authenticate/);
  });

  test("no signed-out language without a confirming dead verdict", async () => {
    // Rotation failure + an unreachable classifier ⇒ generic failure only.
    const unreachableRung = new RecoveryRung({
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher: { rotatePsidts: mock(async () => ({ rotated: false })) },
      cookieStore: { load: mock(async () => ({ cookies: postNovFullJar() })) },
      classifier: { classify: mock(async () => { throw new Error("probe unavailable"); }) },
      rearm: mock(async () => { throw new Error("unreachable"); }),
      logger: makeLogger() as never,
    });
    const err = await unreachableRung.recover("p").catch((e: unknown) => e as Error);
    expect(err.message).toMatch(/Session refresh failed for profile 'p'/);
    expect(err.message).not.toContain("signed out");

    // Rotation failure on a live binding ⇒ NO error at all (the old terminal
    // verdict is gone; ticket #43).
    const liveRung = new RecoveryRung({
      rotationClient: { rotate: mock(async () => ({ rotated: false, withheld: true })) },
      refresher: { rotatePsidts: mock(async () => ({ rotated: false })) },
      cookieStore: { load: mock(async () => ({ cookies: postNovFullJar() })) },
      classifier: { classify: mock(async () => "live" as const) },
      rearm: mock(async () => ({ secure_1psid: "psid", secure_1psidts: "ts", cookies: postNovFullJar() })),
      logger: makeLogger() as never,
    });
    await expect(liveRung.recover("p")).resolves.toBeTruthy();
  });
});

describe("auth-regression: L1 fast path (ticket #43)", () => {
  test("an L1 mint completes recovery without spawning any browser", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    // Driver-fake spawn counter: the real BrowserRefresher's ONLY route to a
    // playwright process is driver.openHeadless — the counter must stay at
    // zero when L1 mints.
    const driver = makeDriver(postNovFullJar());
    const refresher = new BrowserRefresher({ driver, cookieStore: store, logger: makeLogger() as never });
    const rotationClient = { rotate: mock(async () => ({ rotated: true, minted: [] })) };
    const recovery = new RecoveryRung({
      rotationClient,
      refresher,
      cookieStore: store,
      classifier: { classify: mock(async () => { throw new Error("verdict rung must not run after an L1 mint"); }) },
      rearm: async (profile) => {
        const { cookies } = await store.load(profile);
        return { secure_1psid: "psid", secure_1psidts: psidtsValue(cookies) ?? null, cookies };
      },
      logger: makeLogger() as never,
    });

    // Real CookieSession with the real rung wired in; a fresh jar means no
    // rotation is in flight, so recover() goes straight to the ladder.
    const deps = makeSessionDeps({ cookieStore: store, recovery });
    const session = makeSession(deps);
    await session.ensureSession("p");
    expect(session.rotationInFlight("p")).toBe(false);

    const armed = await session.recover("p");

    expect(armed.secure_1psid).toBe("psid");
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(driver.openHeadless.mock.calls.length).toBe(0);
    expect(driver.openHeadless).not.toHaveBeenCalled();
  });
});
