import chalk from "chalk";
import type { AuthResult, Cookie, SessionState } from "../core/types.ts";
import { Logger } from "../infrastructure/logger.ts";
import { AuthenticationError, LoginCancelledError, LoginTimeoutError, LoginUnroutableError, RotationRequestError } from "../core/errors.ts";
import { getDefaultProfileName } from "../infrastructure/config.ts";
import { validateProfileName } from "../infrastructure/validators.ts";
import { isRunningElevated, ElevationError } from "../infrastructure/elevation.ts";
import { CookieValidator, findRoutableCookieValue, isRoutableTo, routableCookieRows } from "./cookie-validation.ts";
import { CookieStore } from "./cookie-store.ts";
import { RotationCooldown, type RotationCooldownSeam } from "./rotation-cooldown.ts";
import { SessionKeepalive, type SessionKeepaliveOptions } from "./session-keepalive.ts";
import { SessionClassifier, type SessionProbeResult } from "./session-classifier.ts";

// The facade is the only sanctioned import surface outside src/auth — re-export the probe result type for commands.
export type { SessionProbeResult } from "./session-classifier.ts";
import { BrowserRefresher, type RefresherDriver, type RotationResult } from "./browser-refresher.ts";
import { RecoveryRung } from "./recovery.ts";
import { RotationClient, browserFallbackWorthy, type RotationResult as L1RotationResult } from "./rotation-client.ts";
import { PlaywrightCliDriver, isBrowserClosedError } from "../services/playwright-cli-driver.ts";
import {
  GEMINI_APP_URL,
  OSID_COOKIE_NAME,
  OSID_REQUIRED_DOMAIN,
  PSIDTS_COOKIE_NAME,
  PSID_COOKIE_NAME,
  SECURE_OSID_COOKIE_NAME,
  filterToGeminiDomains,
} from "./auth-constants.ts";
import { hasRequiredOsid, secondaryBindingIsLive } from "./cookie-policy.ts";
import { sleep } from "./timing.ts";
import { spawnDetachedRefreshRunner } from "./refresh-runner.ts";
import { makeRunnerLockObserver, type RunnerLockObserver } from "./refresh-runner-lock.ts";

const STALE_JAR_MS = 30 * 60 * 1000;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
// Wait ceiling >= the runner's rotation budget (60 s) plus browser-open
// margin (openspec/changes/fix-rotation-dead-end): the await must be able to
// cover the full rotation it is awaiting. Unraced field rotations land in
// ~6-10 s, so the common case still returns on the first or second poll.
const DEFAULT_ROTATION_WAIT_MS = 90_000;

interface ArmRecord {
  psidts: string | null;
  stale: boolean;
}

export interface ArmedSession {
  secure_1psid: string;
  secure_1psidts: string | null;
  cookies: Cookie[];
}

/**
 * The wire surface handed to the gemini-web-sdk client (spec #38, ticket #41).
 * `routableCookies` is EVERY jar row routable to the Gemini app URL — the same
 * set `session-classifier.ts:buildCookieHeader` sends on its probe — because
 * Google's 2026-11-20 change makes the app host 302 unless the full cookie set
 * (host-only `OSID` included) is presented. `secure1psid`/`secure1psidts`
 * remain the arming key: the cache and rotation waits compare the routable
 * PSIDTS value (or null), not the full row set.
 */
export interface SdkCookieConfig {
  secure1psid: string;
  secure1psidts: string | null;
  routableCookies: Cookie[];
}

export interface CaptureDriver {
  openHeaded(url: string, profile: string, session?: string): Promise<void>;
  cookieList(session: string): Promise<Cookie[]>;
  cookieListFromState(session: string): Promise<Cookie[]>;
  closeSession(session: string): Promise<void>;
}

export interface CookieSessionDeps {
  cookieStore: Pick<CookieStore, "load" | "getJarMtime" | "saveFullJar">;
  validator: Pick<CookieValidator, "validate">;
  refresher: Pick<BrowserRefresher, "rotatePsidts">;
  // L1 (spec #38, ticket #45): the fast HTTP RotateCookies rung shared by
  // manual refresh and the keepalive — the SAME instance the recovery rung
  // holds, so the mtime floor and in-process claim see one rotation stream.
  rotationClient: Pick<RotationClient, "rotate">;
  cooldown: RotationCooldownSeam;
  classifier: Pick<SessionClassifier, "classify" | "classifyDetailed">;
  recovery: Pick<RecoveryRung, "recover">;
  logger: Logger;
  spawnRefreshRunner: (profile: string) => void | Promise<void>;
  listProfiles: () => Promise<string[]>;
  conversationLookup: { profileHasConversation(profileName: string, conversationId: string): Promise<boolean> };
  driver: CaptureDriver;
  // Cross-process completion signal for waitForRotation (2026-09-17): the
  // refresh-runner.lock observer. Absent/unset means the lock cannot be
  // observed and the wait must stay conservative.
  runnerLock?: RunnerLockObserver;
  pollIntervalMs?: number;
  rotationWaitMs?: number;
}

function arm(cookies: Cookie[]): ArmedSession {
  const config = toSdkCookieConfig(cookies);
  return {
    secure_1psid: config.secure1psid,
    secure_1psidts: config.secure1psidts,
    cookies,
  };
}

export function toSdkCookieConfig(cookies: Cookie[]): SdkCookieConfig {
  return {
    secure1psid: findRoutableCookieValue(cookies, PSID_COOKIE_NAME) ?? "",
    secure1psidts: findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME),
    routableCookies: routableCookieRows(cookies),
  };
}

export function psidtsExpiry(cookies: Cookie[]): Date | null {
  for (const cookie of cookies) {
    if (cookie.name === PSIDTS_COOKIE_NAME && cookie.expires > 0) {
      return new Date(cookie.expires * 1000);
    }
  }
  return null;
}

export class CookieSession {
  private readonly deps: CookieSessionDeps;
  private readonly pollIntervalMs: number;
  private readonly rotationWaitMs: number;
  private readonly runnerLock: RunnerLockObserver;
  private readonly spawnedRunnerProfiles = new Set<string>();
  private readonly lastArm = new Map<string, ArmRecord>();

  constructor(deps: CookieSessionDeps) {
    this.deps = deps;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.rotationWaitMs = deps.rotationWaitMs ?? DEFAULT_ROTATION_WAIT_MS;
    // Unobservable lock (direct constructions): assume in flight so the wait
    // falls back to its timeout instead of concluding on a blind spot.
    this.runnerLock = deps.runnerLock ?? { isActive: async () => true };
  }

  createKeepalive(profile: string, options?: SessionKeepaliveOptions): SessionKeepalive {
    return new SessionKeepalive(profile, {
      cookieStore: this.deps.cookieStore,
      rotationClient: this.deps.rotationClient,
      refresher: this.deps.refresher,
      cooldown: this.deps.cooldown,
      logger: new Logger("session-keepalive"),
    }, options);
  }

  async ensureSession(profile?: string): Promise<ArmedSession> {
    const name = profile ?? await getDefaultProfileName();
    validateProfileName(name);

    const { cookies } = await this.deps.cookieStore.load(name);
    this.deps.validator.validate(cookies);

    const mtime = await this.deps.cookieStore.getJarMtime(name);
    const stale = mtime === null || Date.now() - mtime.getTime() > STALE_JAR_MS;
    if (stale && !this.spawnedRunnerProfiles.has(name)) {
      this.spawnedRunnerProfiles.add(name);
      // Fire-and-forget: the spawn guard may skip (single-flight lock held by
      // another process's runner) and never rejects.
      void Promise.resolve(this.deps.spawnRefreshRunner(name)).catch(() => {});
    }
    this.lastArm.set(name, {
      psidts: findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME),
      stale,
    });

    return arm(cookies);
  }

  rotationInFlight(profile: string): boolean {
    const record = this.lastArm.get(profile);
    return record !== undefined && record.stale;
  }

  // Awaits the detached runner's rotation by observing the only cross-process
  // truths the facade shares with it: the on-disk jar and the runner lock
  // (openspec/changes/await-detached-rotation-on-empty-list, design D2;
  // lock completion added 2026-09-17). Passive by contract — spawns nothing,
  // writes nothing (lastArm bookkeeping aside), never rejects.
  async waitForRotation(
    profile: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<ArmedSession | null> {
    const record = this.lastArm.get(profile);
    if (!record || !record.stale) {
      return null;
    }

    const timeoutMs = opts.timeoutMs ?? this.rotationWaitMs;
    const deadline = Date.now() + timeoutMs;
    // The spawning parent acquires refresh-runner.lock before spawn returns,
    // but the spawn is fire-and-forget from ensureSession — absence is only
    // trusted once the lock was observed, or after 2 poll intervals.
    let lockSeen = false;
    let polls = 0;
    for (;;) {
      try {
        const { cookies } = await this.deps.cookieStore.load(profile);
        const observed = findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME);
        if (observed !== null && observed !== record.psidts) {
          this.lastArm.set(profile, { psidts: observed, stale: false });
          this.deps.logger.info(
            `Rotation observed for profile '${profile}' — re-arming from the refreshed jar`,
          );
          return arm(cookies);
        }
      } catch (err) {
        this.deps.logger.debug(`waitForRotation(${profile}): jar poll failed: ${err}`);
      }
      const runnerActive = await this.runnerLock.isActive(profile);
      if (runnerActive) {
        lockSeen = true;
      } else if (lockSeen || polls >= 2) {
        // The runner concluded (lock released in runRefresh's finally, or the
        // stale sweep judged it dead) without a jar change: the rotation will
        // never land from this runner. Record the conclusion so
        // rotationInFlight — and the await hint that filters on it — stays
        // honest instead of claiming "still in flight" for the full ceiling.
        this.lastArm.set(profile, { psidts: record.psidts, stale: false });
        this.deps.logger.info(
          `waitForRotation(${profile}): detached rotation concluded without a jar change`,
        );
        return null;
      }
      if (Date.now() >= deadline) {
        this.deps.logger.info(
          `waitForRotation(${profile}): no PSIDTS change within ${timeoutMs}ms (detached rotation still in flight)`,
        );
        return null;
      }
      await sleep(this.pollIntervalMs);
      polls++;
    }
  }

  async captureLogin(
    profile?: string,
    opts: { mode?: "auth" | "renew"; timeoutMs?: number } = {},
  ): Promise<AuthResult> {
    const mode = opts.mode ?? "auth";
    const timeoutMs = opts.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    const name = profile ?? await getDefaultProfileName();
    validateProfileName(name);

    if (isRunningElevated()) {
      throw new ElevationError();
    }

    this.notify(name, mode);
    try {
      await this.deps.driver.openHeaded(GEMINI_APP_URL, name, name);
      await this.waitForGate(name, timeoutMs);

      const jar = await this.deps.driver.cookieListFromState(name);
      const payload = filterToGeminiDomains(jar);
      // Single pre-save backstop (spec #38, ticket #44): the T3 validator
      // already encodes the full post-Nov policy — tier-1 PSID/SID/OSID plus
      // PSIDTS-unless-binding-live — so the gate above and this check share
      // one rule set and there is deliberately no duplicate PSIDTS-specific
      // rejection here. A throw leaves the pre-existing jar byte-for-byte.
      try {
        this.deps.validator.validate(payload);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new LoginUnroutableError(
          `Captured jar failed validation: ${detail}. The pre-existing jar has been preserved byte-for-byte.`,
        );
      }
      await this.deps.cookieStore.saveFullJar(name, payload);

      const expiresAt = psidtsExpiry(payload);
      this.confirm(mode, payload.length, expiresAt, payload);
      return { cookies: payload, expiresAt };
    } finally {
      try {
        await this.deps.driver.closeSession(name);
      } catch (err) {
        this.deps.logger.warn(`Failed to close browser: ${err}`);
      }
    }
  }

  async probe(profile: string): Promise<SessionState> {
    return await this.deps.classifier.classify(profile);
  }

  async probeDetailed(profile: string): Promise<SessionProbeResult> {
    return await this.deps.classifier.classifyDetailed(profile);
  }

  // L1-first manual refresh (spec #38, ticket #45, decision D1): the fast
  // HTTP mint runs inside the unchanged cooldown gate; the browser engine is
  // the fallback rung and fires only on the shared L1 failure set
  // (`browserFallbackWorthy`). Guard shapes (rateLimited/inFlight) report
  // "no rotation" without opening a browser.
  async refresh(profile: string): Promise<RotationResult> {
    if (!this.deps.cooldown.canRotate(profile)) {
      this.deps.logger.debug(
        `Manual refresh suppressed for profile '${profile}': within the shared rotation floor window`,
      );
      return { rotated: false };
    }
    const { cookies } = await this.deps.cookieStore.load(profile);
    const baseline = findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME);

    let l1: L1RotationResult;
    try {
      l1 = await this.deps.rotationClient.rotate(profile);
    } catch (err) {
      // The client's contract is never-throw; a contract violation degrades
      // to "L1 failed" so the browser rung still gets its chance.
      this.deps.logger.warn(
        `Manual refresh L1 rung threw for profile '${profile}': ${err}; falling back to the browser rung`,
      );
      l1 = {
        rotated: false,
        error: new RotationRequestError(
          `Manual refresh RotateCookies rung threw for profile '${profile}'`,
          err instanceof Error ? err : undefined,
        ),
      };
    }

    if (l1.rotated) {
      this.deps.cooldown.record(profile);
      this.deps.logger.info(
        `Manual refresh for profile '${profile}': L1 RotateCookies minted fresh cookies; browser rung skipped`,
      );
      return { rotated: true };
    }

    if (!browserFallbackWorthy(l1)) {
      this.deps.logger.debug(
        `Manual refresh for profile '${profile}': L1 rotation recently handled or in flight; no rotation performed`,
      );
      return { rotated: false };
    }

    const result = await this.deps.refresher.rotatePsidts(profile, baseline);
    if (result.rotated) {
      this.deps.cooldown.record(profile);
    }
    return result;
  }

  async recover(profile: string): Promise<ArmedSession> {
    // De-race (openspec/changes/fix-rotation-dead-end): a detached rotation
    // may still be in flight for this profile; awaiting it is passive and,
    // when it lands, recovery re-arms without opening a browser - and without
    // colliding with the runner's shared playwright session/persistent dir.
    if (this.rotationInFlight(profile)) {
      const landed = await this.waitForRotation(profile);
      if (landed !== null) {
        this.deps.logger.info(
          `recover(${profile}): detached rotation landed during the wait - re-arming instead of opening a recovery browser`,
        );
        return landed;
      }
    }
    return await this.deps.recovery.recover(profile);
  }

  async activeProfiles(): Promise<string[]> {
    const profiles = await this.deps.listProfiles();
    const active: string[] = [];
    for (const name of profiles) {
      const state = await this.deps.classifier.classify(name).catch(() => "dead" as const);
      if (state === "live") {
        active.push(name);
      }
    }
    return active;
  }

  async findProfileForConversation(conversationId: string): Promise<string | null> {
    // Pass 1 (unchanged): live profiles only, list order. This is the
    // historical path — it preserves the "live-first" routing contract that
    // the multi-profile read commands rely on.
    const profiles = await this.activeProfiles();
    for (const name of profiles) {
      try {
        if (await this.deps.conversationLookup.profileHasConversation(name, conversationId)) {
          return name;
        }
      } catch {
        continue;
      }
    }

    // Cold-invocation arming (fix-8 review gap-3): in a fresh `fetch`/
    // `continue` without `-p`, nothing arms the configured profiles before
    // this method runs (activeProfiles/classifier load jars without arming),
    // so every waitForRotation below would return null and pass 2 would
    // consult no one — the exact field scenario this change exists for.
    // Arm each configured profile that has no arm record yet this invocation,
    // in listProfiles() order. Arming a stale jar spawns the detached runner
    // that backs the wait (single-flight guarded); a fresh jar is an
    // in-process read. A jar that fails validation or loading skips the
    // profile without aborting the routing for the others. Never re-arm:
    // an ensureSession after a landed rotation records stale:false and would
    // wrongly exclude that profile from the wait, which must compare against
    // the ORIGINAL stale-arm baseline.
    const toArm = await this.deps.listProfiles();
    for (const name of toArm) {
      if (this.lastArm.has(name)) continue;
      try {
        await this.ensureSession(name);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn(
          `findProfileForConversation: arming skipped for profile '${name}': ${detail}`,
        );
      }
    }

    // Pass 2 (fix-8): conversations owned only by a stale-but-recoverable
    // profile would otherwise be unresolvable. `waitForRotation` resolves
    // non-null only when the profile was armed stale THIS invocation AND its
    // detached rotation has landed (it returns null for fresh arms and on
    // timeout). The waits run in parallel — the ceiling is per-profile, not
    // aggregate. We do NOT spawn a second runner, do NOT write cookies, and
    // preserve listProfiles() order. Live profiles retain priority in pass
    // 1 even when pass 2 would also match.
    const configuredProfiles = await this.deps.listProfiles();
    const settled = await Promise.all(
      configuredProfiles.map(async (name) => {
        const landed = await this.waitForRotation(name).catch(() => null);
        return { name, landed };
      }),
    );
    for (const { name, landed } of settled) {
      if (landed === null) continue;
      try {
        if (await this.deps.conversationLookup.profileHasConversation(name, conversationId)) {
          return name;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  // The capture gate over the shared policy (spec #38, ticket #44 — reverses
  // fix-7's accepted risk per notebooklm-py #2534). Accept when the observed
  // browser rows hold every tier-1 requirement:
  //   - a gemini-routable __Secure-1PSID (unchanged),
  //   - host-only OSID on gemini.google.com (__Secure-OSID does not
  //     substitute — decision #48), via the policy module's hasRequiredOsid,
  //   - __Secure-1PSIDTS routable OR a live secondary binding among the rows
  //     (Google sign-in frequently does not mint a .google.com PSIDTS; a
  //     healthy binding-only capture must not hang for the full budget and
  //     then fail).
  // The poll sees raw browser rows (domains/expiries included), so the
  // policy's row-aware predicates apply to them directly. Requirement
  // decisions route through cookie-policy.ts so the gate and the validator
  // backstop cannot drift apart.
  private captureSatisfied(cookies: Cookie[]): boolean {
    const psidRoutable = cookies.some(
      (c) => c.name === PSID_COOKIE_NAME && isRoutableTo(c, GEMINI_APP_URL),
    );
    if (!psidRoutable) {
      return false;
    }
    if (!hasRequiredOsid(new Set(cookies.map((c) => c.name)), cookies)) {
      return false;
    }
    const psidtsRoutable = cookies.some(
      (c) => c.name === PSIDTS_COOKIE_NAME && isRoutableTo(c, GEMINI_APP_URL),
    );
    return psidtsRoutable || secondaryBindingIsLive(cookies);
  }

  // Names precisely which gate requirement the last observed rows fail, for
  // the deadline guidance (ticket #44 item 3). Mirrors captureSatisfied
  // clause by clause.
  private missingCaptureRequirements(cookies: Cookie[]): string[] {
    const missing: string[] = [];
    if (!cookies.some((c) => c.name === PSID_COOKIE_NAME && isRoutableTo(c, GEMINI_APP_URL))) {
      missing.push(`a gemini-routable ${PSID_COOKIE_NAME}`);
    }
    if (!hasRequiredOsid(new Set(cookies.map((c) => c.name)), cookies)) {
      missing.push(
        `${OSID_COOKIE_NAME} scoped to ${OSID_REQUIRED_DOMAIN} ` +
          `(${SECURE_OSID_COOKIE_NAME} does not substitute)`,
      );
    }
    const psidtsRoutable = cookies.some(
      (c) => c.name === PSIDTS_COOKIE_NAME && isRoutableTo(c, GEMINI_APP_URL),
    );
    if (!psidtsRoutable && !secondaryBindingIsLive(cookies)) {
      missing.push(`${PSIDTS_COOKIE_NAME} (required unless the secondary binding is live)`);
    }
    return missing;
  }

  private async waitForGate(session: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const observedScopes = new Set<string>();
    let sawAuthCookie = false;
    let lastObserved: Cookie[] | null = null;
    for (;;) {
      try {
        const cookies = await this.deps.driver.cookieList(session);
        lastObserved = cookies;
        if (this.captureSatisfied(cookies)) {
          return;
        }
        for (const c of cookies) {
          if (
            c.name === PSID_COOKIE_NAME ||
            c.name === PSIDTS_COOKIE_NAME ||
            c.name === OSID_COOKIE_NAME
          ) {
            sawAuthCookie = true;
            observedScopes.add(c.domain);
          }
        }
      } catch (err) {
        if (isBrowserClosedError(err)) {
          this.deps.logger.info(`Gate poll cancelled: browser session '${session}' is no longer open`);
          throw new LoginCancelledError();
        }
        this.deps.logger.debug(`Gate poll failed: ${err}`);
      }
      if (Date.now() >= deadline) {
        if (sawAuthCookie && lastObserved !== null) {
          const missing = this.missingCaptureRequirements(lastObserved).join("; ");
          const scopes = [...observedScopes].join(", ") || "(none)";
          throw new LoginUnroutableError(
            `Authentication timed out without a capturable session — missing: ${missing || "(unspecified)"}. ` +
              `Observed scopes: [${scopes}]. Reload the ${GEMINI_APP_URL} page in the login browser, ` +
              `or re-run 'gemiterm auth' and complete sign-in.`,
          );
        }
        throw new LoginTimeoutError(timeoutMs);
      }
      await sleep(this.pollIntervalMs);
    }
  }

  private notify(profileName: string, mode: "auth" | "renew"): void {
    if (mode === "renew") {
      console.log(chalk.cyan(`\n🔄 Renewing session → ${GEMINI_APP_URL}  (profile: ${profileName})`));
      console.log(
        chalk.dim("   Loading existing cookies — if expired, log in to extend your session.\n"),
      );
      return;
    }
    console.log(chalk.cyan(`\n🔍 Opening headed browser → ${GEMINI_APP_URL}  (profile: ${profileName})`));
    console.log(
      chalk.dim("   Log in manually — we'll auto-detect and close the browser when you're in.\n"),
    );
  }

  private confirm(mode: "auth" | "renew", cookieCount: number, expiresAt: Date | null, cookies: Cookie[]): void {
    if (mode === "renew") {
      console.log(chalk.green(`\n✅ Session renewed — saving state…`));
      console.log(chalk.green(`Renewal successful! (${cookieCount} cookies captured)`));
    } else {
      console.log(chalk.green(`\n✅ Login auto-detected — saving state…`));
      console.log(chalk.green(`\nAuthentication successful! (${cookieCount} cookies captured)`));
    }
    if (expiresAt) {
      console.log(chalk.dim(`Session expires: ${expiresAt.toLocaleString()}`));
    }
    const hasSid = cookies.some((c) => c.name === PSID_COOKIE_NAME);
    console.log(chalk.dim(`   Has ${PSID_COOKIE_NAME}: ${hasSid ? "✅" : "❌"}`));
    // Post-Nov capture surface (spec #38, ticket #44): report the app-host
    // requirement and the PSIDTS waiver state alongside the PSID line.
    const osidOk = hasRequiredOsid(new Set(cookies.map((c) => c.name)), cookies);
    const bindingLive = secondaryBindingIsLive(cookies);
    console.log(
      chalk.dim(
        `   ${OSID_COOKIE_NAME} @ ${OSID_REQUIRED_DOMAIN}: ${osidOk ? "✅" : "❌"} · ` +
          `secondary binding ${bindingLive ? "live" : "incomplete/expired"}`,
      ),
    );
  }
}

export interface ProbeClient {
  listChats(options?: { limit?: number }): Promise<{ id: string }[]>;
}

export interface CreateCookieSessionDeps {
  logger: Logger;
  driver?: CaptureDriver & RefresherDriver;
  cookieStore?: CookieStore;
  listProfiles: () => Promise<string[]>;
  spawnRefreshRunner?: (profile: string) => void | Promise<void>;
  createProbeClient: (
    config: SdkCookieConfig,
    profile: string,
  ) => ProbeClient | Promise<ProbeClient>;
}

export function createCookieSession(deps: CreateCookieSessionDeps): CookieSession {
  const logger = deps.logger;
  const cookieStore = deps.cookieStore ?? new CookieStore();
  const driver = deps.driver ?? new PlaywrightCliDriver();
  const refresher = new BrowserRefresher({ driver, cookieStore, logger });

  const makeProbeClient = async (profile: string): Promise<ProbeClient> => {
    const { cookies } = await cookieStore.load(profile);
    return await deps.createProbeClient(toSdkCookieConfig(cookies), profile);
  };

  const classifier = new SessionClassifier({
    cookieStore,
    // No limit: GeminiClientService.listChats fetches all chats and slices client-side,
    // so the probe sees the full list and classifyDetailed's chatCount is real.
    probeChats: async (profile) =>
      await makeProbeClient(profile).then((c) => c.listChats()).catch(() => []),
  });

  let session!: CookieSession;
  const rotationClient = new RotationClient({ cookieStore, logger });
  const recovery = new RecoveryRung({
    rotationClient,
    refresher,
    cookieStore,
    classifier,
    logger,
    rearm: async (profile) => session.ensureSession(profile),
  });

  session = new CookieSession({
    cookieStore,
    validator: new CookieValidator({ logger }),
    refresher,
    rotationClient,
    cooldown: new RotationCooldown(),
    classifier,
    recovery,
    logger,
    spawnRefreshRunner: deps.spawnRefreshRunner ?? spawnDetachedRefreshRunner,
    runnerLock: makeRunnerLockObserver(),
    listProfiles: deps.listProfiles,
    conversationLookup: {
      profileHasConversation: async (profileName, conversationId) => {
        try {
          const chats = await makeProbeClient(profileName).then((c) => c.listChats());
          return chats.some((chat) => chat.id === conversationId);
        } catch {
          return false;
        }
      },
    },
    driver,
  });
  return session;
}
