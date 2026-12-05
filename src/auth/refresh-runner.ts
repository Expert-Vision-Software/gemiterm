#!/usr/bin/env bun

import { Logger } from "../infrastructure/logger.ts";
import { PlaywrightCliDriver } from "../services/playwright-cli-driver.ts";
import { CookieStore } from "./cookie-store.ts";
import { BrowserRefresher } from "./browser-refresher.ts";
import { RotationClient, attemptL1 } from "./rotation-client.ts";
import { PSIDTS_COOKIE_NAME } from "./auth-constants.ts";
import { findRoutableCookieValue } from "./cookie-validation.ts";
import { makeRunnerLock, type RunnerLock } from "./refresh-runner-lock.ts";
import { joinPath, getLogFilePath, getConfigDir, resolvePath } from "../infrastructure/path-utils.ts";
import { openAppendFd } from "../infrastructure/io.ts";

export function refreshRunnerEntryPath(): string {
  return joinPath(import.meta.dir, "refresh-runner.ts");
}

export interface DetachedSpawnOptions {
  stdin: "ignore";
  stdout: number | "ignore";
  stderr: number | "ignore";
  detached: boolean;
  windowsHide: boolean;
  env: Record<string, string | undefined>;
}

export interface DetachedSpawnDeps {
  openLogFd?: (path: string) => number;
  spawn?: (cmd: string[], options: DetachedSpawnOptions) => { exited: Promise<number> };
  lock?: RunnerLock;
}

// Single-flight per profile across processes (openspec/changes/
// fix-rotation-dead-end): the parent acquires refresh-runner.lock and skips
// the spawn when a fresh lock is held; the child releases it in runRefresh's
// finally. Never rejects; a lock-write failure degrades to an unguarded spawn.
export async function spawnDetachedRefreshRunner(profile: string, deps: DetachedSpawnDeps = {}): Promise<void> {
  const lock = deps.lock ?? makeRunnerLock();
  let guarded = true;
  try {
    guarded = await lock.tryAcquire(profile);
  } catch {
    guarded = true;
  }
  if (!guarded) return;

  const spawn = deps.spawn ?? ((cmd: string[], options: DetachedSpawnOptions) => Bun.spawn(cmd, options));
  let output: number | "ignore" = "ignore";
  try {
    output = (deps.openLogFd ?? openAppendFd)(getLogFilePath());
  } catch {
    // a logging failure must never block a refresh (spec: "Detached refresh-runner
    // survives the CLI and is observable", openspec/changes/fix-1-cookie-session-core)
  }
  try {
    const proc = spawn([process.execPath, refreshRunnerEntryPath(), profile], {
      stdin: "ignore",
      stdout: output,
      stderr: output,
      detached: true,
      // The detached runner's own console window would flash on Windows (and each
      // detached-parent child spawn forces a new console); hide it.
      windowsHide: true,
      env: { ...process.env, GEMITERM_CONFIG_DIR: resolvePath(getConfigDir()) },
    });
    proc.exited.catch(() => {});
  } catch {
    // spawn failure: release so the next attempt is not blocked for the stale window
    await lock.release(profile).catch(() => {});
  }
}

export interface RunRefreshDeps {
  // L1 (spec #38, ticket #45): the fast HTTP RotateCookies rung, attempted
  // before any browser work. One shared RotationClient/CookieStore instance
  // with the refresher (the createCookieSession wiring pattern), so the
  // client's mtime floor and in-process claim see the same jar the L3 rung
  // persists to.
  rotationClient: Pick<RotationClient, "rotate">;
  refresher: Pick<BrowserRefresher, "rotatePsidts">;
  cookieStore: Pick<CookieStore, "load">;
  logger: Logger;
  releaseLock?: (profile: string) => Promise<void>;
}

// L1-first detached refresh (spec #38, ticket #45, decision D1): the
// browser engine is the FALLBACK rung, so routine staleness never opens a
// browser. L1 mints ⇒ L3 never runs (only one side may rotate a session's
// PSIDTS — the D1 race doctrine). L3 fires only on the shared failure set
// resolved by `attemptL1` (ineligible/withheld/definitive/error). Guard
// shapes (rateLimited/inFlight) end the run quietly. Locking/single-flight
// semantics are untouched: the lock is acquired by the spawning parent and
// released in the finally on every path.
export async function runRefresh(profile: string, deps: RunRefreshDeps): Promise<{ rotated: boolean }> {
  const releaseLock = deps.releaseLock ?? makeRunnerLock().release;
  try {
    deps.logger.info(`refresh-runner(${profile}): starting (pid=${process.pid})`);
    let baseline: string | null = null;
    try {
      const { cookies } = await deps.cookieStore.load(profile);
      baseline = findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME);
    } catch (err) {
      deps.logger.info(
        `refresh-runner: no stored jar for profile '${profile}' (${err instanceof Error ? err.message : String(err)}); refreshing with null baseline`,
      );
    }

    // L1 — best-effort HTTP mint via the shared ladder head. rotated:false
    // is "no mint", never signed-out evidence (anti-pattern 3); a contract
    // violation degrades inside attemptL1 to "L1 failed" so the browser
    // rung still gets its chance (recovery precedent).
    const { l1, runBrowser } = await attemptL1(() => deps.rotationClient.rotate(profile), {
      profile,
      label: "Refresh runner",
      onThrow: (err) => {
        deps.logger.warn(
          `refresh-runner(${profile}): L1 rung threw (${err instanceof Error ? err.message : String(err)}); falling through to the browser rung`,
        );
      },
    });
    if (l1.rotated) {
      deps.logger.info(`refresh-runner(${profile}): L1 RotateCookies minted fresh cookies; browser rung skipped`);
      return { rotated: true };
    }
    if (!runBrowser) {
      // rateLimited (a rotation just landed — the fresh mtime proves it) or
      // inFlight (another caller owns this process's POST): nothing for a
      // browser to fix.
      deps.logger.info(`refresh-runner(${profile}): L1 rotation recently handled or in flight; browser rung skipped`);
      return { rotated: false };
    }
    deps.logger.info(`refresh-runner(${profile}): L1 yielded no mint (ineligible/withheld/definitive/error); falling through to the browser rung`);

    try {
      const result = await deps.refresher.rotatePsidts(profile, baseline);
      deps.logger.info(`refresh-runner(${profile}): rotated=${result.rotated}`);
      return { rotated: result.rotated };
    } catch (err) {
      deps.logger.warn(
        `refresh-runner(${profile}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { rotated: false };
    }
  } finally {
    await releaseLock(profile).catch(() => {});
  }
}

if (import.meta.main) {
  const profile = process.argv[2];
  if (!profile) {
    process.stderr.write("usage: bun src/auth/refresh-runner.ts <profile>\n");
    process.exit(1);
  }
  const logger = new Logger("refresh-runner");
  const cookieStore = new CookieStore();
  await runRefresh(profile, {
    rotationClient: new RotationClient({ cookieStore, logger }),
    refresher: new BrowserRefresher({
      driver: new PlaywrightCliDriver(),
      cookieStore,
      logger,
    }),
    cookieStore,
    logger,
  });
  process.exit(0);
}

