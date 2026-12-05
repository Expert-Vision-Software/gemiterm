// Invariant: the keepalive loop records the POST-rotation PSIDTS as its
// baseline (fix-5-audit-remediations). The bug: `tick()` recorded the
// pre-rotation disk value, so after the first rotation every 10-minute tick
// re-spawned the browser forever (the no-op fast path was unreachable).
// Driven against the real CookieStore (on-disk truth) with a fake refresher
// that actually persists a new PSIDTS — the fake mutation is the audit's
// exact repro of why the original tests passed vacuously.
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { SessionKeepalive } from "../../src/auth/session-keepalive.ts";
import { RotationCooldown } from "../../src/auth/rotation-cooldown.ts";
import { RotationClient } from "../../src/auth/rotation-client.ts";
import { freshFullJar, postNovFullJar } from "./fixtures.ts";
import { setupIsolation, teardownIsolation, makeLogger, withPsidts, psidtsValue } from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

describe("auth-regression: keepalive baseline", () => {
  test("post-rotation PSIDTS becomes the baseline; the next in-interval tick skips the refresher", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", freshFullJar());

    const rotatedJar = withPsidts(freshFullJar(), "rotated-ts");
    const rotatePsidts = mock(async () => {
      await store.saveFullJar("p", rotatedJar);
      return { rotated: true, cookies: rotatedJar };
    });
    let time = 0;

    const keepalive = new SessionKeepalive("p", {
      cookieStore: store,
      refresher: { rotatePsidts },
      cooldown: new RotationCooldown({ now: () => time }),
      logger: makeLogger() as never,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });

    await keepalive.tick();
    expect(rotatePsidts).toHaveBeenCalledTimes(1);
    expect(psidtsValue((await store.load("p")).cookies)).toBe("rotated-ts");

    time += 120_000;
    await keepalive.tick();
    expect(rotatePsidts).toHaveBeenCalledTimes(1);
  });

  test("a rotation result without a cookie jar re-reads the store for the baseline", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", freshFullJar());

    const rotatedJar = withPsidts(freshFullJar(), "rotated-no-jar");
    const rotatePsidts = mock(async () => {
      await store.saveFullJar("p", rotatedJar);
      return { rotated: true };
    });
    let time = 0;

    const keepalive = new SessionKeepalive("p", {
      cookieStore: store,
      refresher: { rotatePsidts },
      cooldown: new RotationCooldown({ now: () => time }),
      logger: makeLogger() as never,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });

    await keepalive.tick();
    expect(rotatePsidts).toHaveBeenCalledTimes(1);

    time += 120_000;
    await keepalive.tick();
    expect(rotatePsidts).toHaveBeenCalledTimes(1);
  });

  // T7 (ticket #45): the L1-first keepalive records the baseline from an L1
  // RotateCookies mint. Driven through the REAL RotationClient (hermetic
  // injectable fetch) so the CAS persistence + baseline re-read contract is
  // exercised end to end, not a fake mint shape.
  test("an L1 RotateCookies mint (real client, hermetic fetch) becomes the baseline and the browser rung stays closed", async () => {
    const store = new CookieStore();
    await store.saveFullJar("p", postNovFullJar());

    const l1 = new RotationClient({
      cookieStore: store,
      // The jar was written milliseconds ago; shift the clock past the 60 s
      // mtime floor so the POST fires.
      now: () => Date.now() + 120_000,
      fetch: (async () => {
        const res = new Response(")]}'\n[]", { status: 200 });
        const expires = new Date((Math.floor(Date.now() / 1000) + 3600) * 1000).toUTCString();
        for (const line of [
          `__Secure-1PSIDTS=minted-l1-baseline; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
          `__Secure-3PSIDTS=minted-l1-baseline-3; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
          `SIDCC=minted-l1-sidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
        ]) {
          res.headers.append("set-cookie", line);
        }
        return res;
      }) as unknown as typeof fetch,
    });
    const rotatePsidts = mock(async () => {
      throw new Error("browser rung must not run after an L1 mint");
    });
    let time = 0;

    const keepalive = new SessionKeepalive("p", {
      cookieStore: store,
      rotationClient: l1,
      refresher: { rotatePsidts },
      cooldown: new RotationCooldown({ now: () => time }),
      logger: makeLogger() as never,
      now: () => time,
      setInterval: () => ({ unref: () => {} }),
    });

    await keepalive.tick();
    expect(rotatePsidts).not.toHaveBeenCalled();
    // On-disk truth: the mint was persisted and IS the new baseline.
    expect(psidtsValue((await store.load("p")).cookies)).toBe("minted-l1-baseline");

    time += 120_000;
    await keepalive.tick();
    expect(rotatePsidts).not.toHaveBeenCalled();
    expect(psidtsValue((await store.load("p")).cookies)).toBe("minted-l1-baseline");
  });
});
