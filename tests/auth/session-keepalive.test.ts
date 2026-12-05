import { describe, test, expect, mock } from "bun:test";
import type { Cookie } from "../../src/core/types.ts";
import { SessionKeepalive } from "../../src/auth/session-keepalive.ts";
import { RotationCooldown } from "../../src/auth/rotation-cooldown.ts";
import type { RotationResult as L1Result } from "../../src/auth/rotation-client.ts";
import { RotationRequestError } from "../../src/core/errors.ts";

function cookie(name: string, value: string): Cookie {
  return {
    name,
    value,
    domain: ".google.com",
    path: "/",
    expires: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

function makeLogger() {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  };
}

function makeCookieStore(psidtsValue: string) {
  return {
    load: mock(async () => ({
      cookies: [
        cookie("__Secure-1PSID", "psid"),
        cookie("__Secure-1PSIDTS", psidtsValue),
      ],
      snapshot: new Map(),
    })),
  };
}

function makeRotationClient(result: L1Result = { rotated: true, minted: [] }) {
  return {
    rotate: mock(async () => result),
  };
}

function makeRefresher(result: { rotated: boolean; cookies?: Cookie[] } = { rotated: true, cookies: [] }) {
  return {
    rotatePsidts: mock(async () => result),
  };
}

function keepaliveDeps(store: unknown, rotationClient: unknown, refresher: unknown, logger: unknown, now: () => number, cooldown = new RotationCooldown()) {
  return {
    cookieStore: store,
    rotationClient,
    refresher,
    cooldown,
    logger,
    now,
    setInterval: () => ({ unref: () => {} }),
  };
}

describe("SessionKeepalive (L1-first, ticket #45)", () => {
  test("first tick rotates via the L1 HTTP rung to establish baseline", async () => {
    const store = makeCookieStore("current-ts");
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));

    await keepalive.tick();

    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
  });

  test("an L1 mint never opens the browser and records the cooldown", async () => {
    let storeValue = "ts1";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    // The real RotationClient persists the minted rows to the jar BEFORE
    // resolving; the fake mirrors that ordering so the baseline re-read sees
    // the minted value.
    const rotationClient = makeRotationClient({
      rotated: true,
      minted: [cookie("__Secure-1PSIDTS", "minted-ts")],
    });
    const refresher = makeRefresher();
    const cooldown = new RotationCooldown();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => time, cooldown));
    await keepalive.tick();

    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(cooldown.canRotate("p", 1)).toBe(false);

    // Baseline update from the L1-minted jar: the next in-interval tick is a
    // no-op fast path (unchanged on-disk value would defeat it, so the fake
    // store serves the minted value as the refreshed jar would).
    (store.load as ReturnType<typeof mock>).mockImplementation(async () => ({
      cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", "minted-ts")],
      snapshot: new Map(),
    }));
    time += 120_000;
    await keepalive.tick();

    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
  });

  test("post-rotation baseline falls back to a store re-read when the L1 result carries no minted rows", async () => {
    let storeValue = "ts1";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    // The real client persists the minted rows via CAS BEFORE resolving; the
    // fake mirrors that so the baseline re-read inside tick 1 sees the mint.
    const rotationClient = {
      rotate: mock(async () => {
        storeValue = "minted-ts";
        return { rotated: true };
      }),
    };
    const refresher = makeRefresher();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => time));
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    // The baseline came from the store re-read (the minted value), so the
    // next in-interval tick skips both rungs.
    time += 120_000;
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
  });

  test.each([
    ["ineligible", { rotated: false, ineligible: true } as L1Result],
    ["withheld", { rotated: false, withheld: true } as L1Result],
    ["definitive (401)", { rotated: false, definitive: true } as L1Result],
    ["error", { rotated: false, error: new RotationRequestError("POST failed") } as L1Result],
  ])("L1 %s falls back to the browser rung exactly once", async (_label, l1) => {
    const store = makeCookieStore("current-ts");
    const rotationClient = makeRotationClient(l1);
    const refresher = makeRefresher({ rotated: true, cookies: [cookie("__Secure-1PSIDTS", "l3-ts")] });
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));
    await keepalive.tick();

    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).toHaveBeenCalledWith("p", null);
  });

  test.each([
    ["rateLimited", { rotated: false, rateLimited: true } as L1Result],
    ["inFlight", { rotated: false, inFlight: true } as L1Result],
  ])("L1 %s reschedules quietly — no browser, no error", async (_label, l1) => {
    const store = makeCookieStore("current-ts");
    const rotationClient = makeRotationClient(l1);
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));
    await keepalive.tick();

    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("reschedul"));
  });

  test("an L1 contract violation degrades to the browser rung (never fatal)", async () => {
    const store = makeCookieStore("current-ts");
    const rotationClient = {
      rotate: mock(async () => {
        throw new Error("rotation client exploded");
      }),
    };
    const refresher = makeRefresher({ rotated: true, cookies: [cookie("__Secure-1PSIDTS", "l3-ts")] });
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));
    await expect(keepalive.tick()).resolves.toBeUndefined();

    expect(refresher.rotatePsidts).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("rotation client exploded"));
  });

  test("a browser-rung failure after an L1 failure stays warn+reschedule", async () => {
    const store = makeCookieStore("current-ts");
    const rotationClient = makeRotationClient({ rotated: false, ineligible: true });
    const refresher = { rotatePsidts: mock(async () => { throw new Error("browser exploded"); }) };
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));
    await expect(keepalive.tick()).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("browser exploded"));
  });

  test("no-op fast path: subsequent tick skips both rungs when baseline unchanged and within interval", async () => {
    const store = makeCookieStore("current-ts");
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));

    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).toHaveBeenCalledTimes(0);
  });

  test("interval expiry: L1 runs again after the interval even if baseline unchanged", async () => {
    let storeValue = "ts";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => time));
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    time += 600_000;
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(2);
  });

  test("60s floor suppresses re-rotation when the baseline changed within the window — neither rung runs", async () => {
    let storeValue = "ts1";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => time));
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    time += 30_000;
    storeValue = "ts2";
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
    expect(refresher.rotatePsidts).toHaveBeenCalledTimes(0);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining("suppressed"));
  });

  test("failed tick logs warning without surfacing error", async () => {
    const store = {
      load: mock(async () => {
        throw new Error("disk error");
      }),
    };
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));

    await keepalive.tick();

    expect(logger.warn).toHaveBeenCalled();
    const msg = logger.warn.mock.calls[0]![0] as string;
    expect(msg).toContain("disk error");
  });

  test("stop prevents any further ticks", async () => {
    const store = makeCookieStore("ts");
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0));

    keepalive.start();
    keepalive.stop();
    await keepalive.tick();

    expect(rotationClient.rotate).not.toHaveBeenCalled();
    expect(refresher.rotatePsidts).not.toHaveBeenCalled();
  });

  test("the browser rung receives lastObservedBaseline on a later L1-failed tick", async () => {
    let storeValue = "ts1";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    const rotationClient = {
      rotate: mock(async (): Promise<L1Result> =>
        storeValue === "ts1" ? { rotated: true, minted: [cookie("__Secure-1PSIDTS", "minted-ts")] } : { rotated: false, ineligible: true },
      ),
    };
    const refresher = makeRefresher();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => time));
    await keepalive.tick();
    expect(refresher.rotatePsidts).not.toHaveBeenCalled();

    time += 600_000;
    storeValue = "ts2";
    await keepalive.tick();
    // Baseline established by the L1 mint, now handed to the browser rung.
    expect(refresher.rotatePsidts).toHaveBeenCalledWith("p", "minted-ts");
  });

  test("rotatePsidts uses custom interval from options", async () => {
    const store = makeCookieStore("ts");
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();

    const keepalive = new SessionKeepalive("p", keepaliveDeps(store, rotationClient, refresher, logger, () => 0), { intervalMs: 30_000 });

    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);
  });

  test("custom cooldown floor is honored when the baseline changed within the window", async () => {
    let storeValue = "ts1";
    const store = {
      load: mock(async () => ({
        cookies: [cookie("__Secure-1PSID", "psid"), cookie("__Secure-1PSIDTS", storeValue)],
        snapshot: new Map(),
      })),
    };
    const rotationClient = makeRotationClient();
    const refresher = makeRefresher();
    const logger = makeLogger();
    let time = 0;

    const keepalive = new SessionKeepalive(
      "p",
      keepaliveDeps(store, rotationClient, refresher, logger, () => time, new RotationCooldown({ floorMs: 120_000, now: () => time })),
    );

    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    time += 90_000;
    storeValue = "ts2";
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(1);

    time += 31_000;
    storeValue = "ts3";
    await keepalive.tick();
    expect(rotationClient.rotate).toHaveBeenCalledTimes(2);
  });
});
