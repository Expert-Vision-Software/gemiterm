// Invariant: the browser rotation engine is the FALLBACK rung at every
// trigger site (spec #38, ticket #45, decision D1). Routine staleness must
// never open a browser: whenever the L1 HTTP RotateCookies rung reports a
// mint, L3 (the only route to a browser is driver.openHeadless — spawn
// counters below) is never invoked. L3 fires only on the shared L1 failure
// set (ineligible/withheld/definitive/error). Drives the REAL detached
// runner, keepalive, facade refresh, BrowserRefresher, and RotationClient
// (hermetic injectable fetch — no network) against on-disk jars.
import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { BrowserRefresher } from "../../src/auth/browser-refresher.ts";
import { RotationClient } from "../../src/auth/rotation-client.ts";
import { RotationCooldown } from "../../src/auth/rotation-cooldown.ts";
import { runRefresh } from "../../src/auth/refresh-runner.ts";
import { makeRunnerLock } from "../../src/auth/refresh-runner-lock.ts";
import { SessionKeepalive } from "../../src/auth/session-keepalive.ts";
import { CookieSession } from "../../src/auth/cookie-session.ts";
import { postNovFullJar, noSidJarForIneligibleL1 } from "./fixtures.ts";
import {
  TEST_DIR,
  setupIsolation,
  teardownIsolation,
  makeDriver,
  makeLogger,
  makeSessionDeps,
  psidtsValue,
  withPsidts,
} from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

const lockPath = (profile: string) => join(TEST_DIR, "profiles", profile, "refresh-runner.lock");

// Hermetic L1: a 200 whose Set-Cookie mints the PSIDTS family (the
// live-validated shape; rotation-client.test.ts is the wire-contract home —
// here the fetch fake is just a mint oracle).
function mintingL1Client(cookieStore: CookieStore): RotationClient {
  return new RotationClient({
    cookieStore,
    // The jar is written milliseconds before the call, so the real Date.now()
    // would trip the 60 s mtime floor; shift the client's clock past it.
    now: () => Date.now() + 120_000,
    fetch: (async () => {
      const res = new Response(")]}'\n[]", { status: 200 });
      const expires = new Date((Math.floor(Date.now() / 1000) + 3600) * 1000).toUTCString();
      for (const line of [
        `__Secure-1PSIDTS=minted-l1-psidts; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
        `__Secure-3PSIDTS=minted-l1-psidts-3; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
        `SIDCC=minted-sidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
      ]) {
        res.headers.append("set-cookie", line);
      }
      return res;
    }) as unknown as typeof fetch,
  });
}

describe("auth-regression: rotation demotion — L1-first everywhere (ticket #45)", () => {
  test("detached runner: an L1 mint completes the refresh with ZERO browser spawns and releases the runner lock", async () => {
    const store = new CookieStore();
    const jar = postNovFullJar();
    await store.saveFullJar("p", jar);

    // Production shape: the spawning parent holds the lock when the child's
    // runRefresh starts; the child releases it in the finally.
    const lock = makeRunnerLock();
    expect(await lock.tryAcquire("p")).toBe(true);

    const driver = makeDriver(withPsidts(postNovFullJar(), "browser-would-mint-this"));
    const refresher = new BrowserRefresher({ driver, cookieStore: store, logger: makeLogger() as never });
    const l1 = mintingL1Client(store);

    const result = await runRefresh("p", {
      rotationClient: l1,
      refresher,
      cookieStore: store,
      logger: makeLogger() as never,
    });

    expect(result.rotated).toBe(true);
    // The spawn counter: the real refresher's ONLY route to a playwright
    // process is driver.openHeadless — it must stay at zero.
    expect(driver.openHeadless.mock.calls.length).toBe(0);
    // The mint was persisted (supersession doctrine) and the lock released.
    expect(psidtsValue((await store.load("p")).cookies)).toBe("minted-l1-psidts");
    expect(existsSync(lockPath("p"))).toBe(false);
  });

  test("detached runner: L1 ineligible falls back to exactly ONE browser rotation", async () => {
    const store = new CookieStore();
    const jar = noSidJarForIneligibleL1();
    await store.saveFullJar("p", jar);

    const driver = makeDriver(withPsidts(postNovFullJar(), "browser-minted-ts"));
    const refresher = new BrowserRefresher({ driver, cookieStore: store, logger: makeLogger() as never });

    const result = await runRefresh("p", {
      // No L1 POST fires for a SID-less jar; the fake only proves it.
      rotationClient: { rotate: mock(async () => ({ rotated: false, ineligible: true })) },
      refresher,
      cookieStore: store,
      logger: makeLogger() as never,
    });

    expect(result.rotated).toBe(true);
    expect(driver.openHeadless.mock.calls.length).toBe(1);
    // The browser rung persisted the full domain-filtered jar (on-disk truth).
    expect(psidtsValue((await store.load("p")).cookies)).toBe("browser-minted-ts");
  });

  test("keepalive: an L1 mint ticks without any browser spawn", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const driver = makeDriver(postNovFullJar());
    const refresher = new BrowserRefresher({ driver, cookieStore: store, logger: makeLogger() as never });
    const l1 = mintingL1Client(store);
    let time = 0;

    const keepalive = new SessionKeepalive("p", {
      cookieStore: store,
      rotationClient: l1,
      refresher,
      cooldown: new RotationCooldown({ now: () => time }),
      logger: makeLogger() as never,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });

    await keepalive.tick();

    expect(driver.openHeadless.mock.calls.length).toBe(0);
    expect(psidtsValue((await store.load("p")).cookies)).toBe("minted-l1-psidts");
  });

  test("facade refresh: an L1 mint never touches the browser rung", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const driver = makeDriver(postNovFullJar());
    const refresher = new BrowserRefresher({ driver, cookieStore: store, logger: makeLogger() as never });
    const l1 = mintingL1Client(store);
    const deps = makeSessionDeps({
      cookieStore: {
        load: (p: string) => store.load(p),
        saveFullJar: (p: string, c: unknown[]) => store.saveFullJar(p, c as never),
        getJarMtime: async () => new Date(),
      },
      refresher,
      rotationClient: l1,
    });
    const session = new CookieSession(deps as never);

    const result = await session.refresh("p");

    expect(result.rotated).toBe(true);
    expect(driver.openHeadless.mock.calls.length).toBe(0);
    expect(psidtsValue((await store.load("p")).cookies)).toBe("minted-l1-psidts");
  });
});
