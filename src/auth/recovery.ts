import type { Cookie, SessionState } from "../core/types.ts";
import type { Logger } from "../infrastructure/logger.ts";
import { AuthenticationError } from "../core/errors.ts";
import type { BrowserRefresher, RotationResult as L3RotationResult } from "./browser-refresher.ts";
import type { RotationClient } from "./rotation-client.ts";
import type { SessionClassifier } from "./session-classifier.ts";
import type { ArmedSession } from "./cookie-session.ts";
import { PSIDTS_COOKIE_NAME } from "./auth-constants.ts";
import { findRoutableCookieValue } from "./cookie-validation.ts";

export interface RecoveryDeps {
  // L1 (spec #38, ticket #42): the fast HTTP RotateCookies rung. Consumed
  // BEFORE any browser work; its result is never a liveness verdict.
  rotationClient: Pick<RotationClient, "rotate">;
  refresher: Pick<BrowserRefresher, "rotatePsidts">;
  cookieStore: { load(profile: string): Promise<{ cookies: Cookie[] }> };
  // Verdict rung (ticket #43): the classifier is the only liveness oracle
  // (docs/auth-cookie-lifecycle.md Appendix A3; research notes §4). No fatal
  // error may leave this rung unconsulted.
  classifier: Pick<SessionClassifier, "classify">;
  rearm: (profile: string) => Promise<ArmedSession>;
  logger: Logger;
}

// L3 trigger set (ticket #43 / decision D1): the browser rung is expensive
// and disturbs the shared persistent profile, so it fires only when L1
// failed in a way a browser page load could fix — ineligible (no POST ever
// fired), withheld (2xx, no mint), definitive (401, DBSC-challenged), or a
// best-effort error. Guard shapes — rateLimited (a rotation just landed; the
// fresh mtime proves it) and inFlight (another caller owns this process's
// POST) — are NOT browser-worthy: both mean "rotation recently handled or
// still running", and the verdict rung decides liveness from the jar, not
// from rotation freshness.
type RotationClientFailure = Exclude<
  Awaited<ReturnType<RotationClient["rotate"]>>,
  { rotated: true }
>;

function browserWorthy(result: RotationClientFailure): boolean {
  return (
    result.ineligible === true ||
    result.withheld === true ||
    result.definitive === true ||
    result.error !== undefined
  );
}

export class RecoveryRung {
  private readonly deps: RecoveryDeps;

  constructor(deps: RecoveryDeps) {
    this.deps = deps;
  }

  async recover(profile: string): Promise<ArmedSession> {
    let baseline: string | null = null;
    try {
      const { cookies } = await this.deps.cookieStore.load(profile);
      baseline = findRoutableCookieValue(cookies, PSIDTS_COOKIE_NAME);
    } catch {
      this.deps.logger.debug(`recovery: no stored jar for profile '${profile}'`);
    }

    // L1 — HTTP RotateCookies POST (fast, no browser). A rotated:false here
    // is "no mint", nothing more — never signed-out evidence (anti-pattern 3).
    let l1Failure: RotationClientFailure | null = null;
    let l1Threw = false;
    try {
      const l1 = await this.deps.rotationClient.rotate(profile);
      if (l1.rotated) {
        this.deps.logger.info(
          `recovery: RotateCookies minted fresh cookies for profile '${profile}' — re-arming without a browser`,
        );
        return await this.rearmSession(profile);
      }
      l1Failure = l1;
    } catch (err) {
      // The client's contract is never-throw (rotation-client.ts); a
      // contract violation still degrades to "L1 failed" so the ladder
      // continues instead of crashing before the browser rung.
      l1Threw = true;
      this.deps.logger.warn(`recovery: RotateCookies rung threw for profile '${profile}': ${err}`);
    }

    let rungError: unknown = null;
    if (l1Threw || (l1Failure !== null && browserWorthy(l1Failure))) {
      let l3: L3RotationResult | null = null;
      try {
        // Distinct session name (openspec/changes/fix-rotation-dead-end):
        // recovery may run while a detached runner is still alive for this
        // profile; sharing `refresh-<profile>` would let either side's
        // finally-close kill the other's browser mid-poll.
        l3 = await this.deps.refresher.rotatePsidts(
          profile,
          baseline,
          undefined,
          `recover-${profile}`,
        );
      } catch (err) {
        rungError = err;
      }
      if (l3 !== null && l3.rotated) {
        this.deps.logger.info(
          `recovery: browser rotation minted a fresh PSIDTS for profile '${profile}' — re-arming`,
        );
        return await this.rearmSession(profile);
      }
    }

    // Verdict rung — runs BEFORE any fatal error (ticket #43): rotation
    // failure alone is never terminal on an authenticated session. The
    // classifier (init GET + listChats) owns the liveness call.
    let verdict: SessionState;
    try {
      verdict = await this.deps.classifier.classify(profile);
    } catch (err) {
      // No verdict ⇒ no signed-out claim, ever. Surface the underlying
      // failure (the rung's, when one threw, else the classifier's) with the
      // pre-existing generic wrap.
      const cause = rungError ?? err;
      throw new AuthenticationError(
        `Session refresh failed for profile '${profile}' (${cause instanceof Error ? cause.message : String(cause)}). Run 'gemiterm auth' to re-authenticate.`,
      );
    }

    if (verdict === "live" || verdict === "phantom") {
      // Authenticated — `phantom` is a signed-in session with zero chats
      // (SessionState, src/core/types.ts), not a sign-out. Recovery
      // succeeds from the existing jar; rotation failure on a live binding
      // is a freshness problem, not a re-auth condition.
      this.deps.logger.info(
        `recovery: no rotation mint for profile '${profile}' but the session check classifies it ${verdict} — re-arming from the stored jar`,
      );
      return await this.rearmSession(profile);
    }

    // dead — the ONLY verdict that may emit signed-out language, and this
    // message is now classifier-backed rather than inferred from rotation
    // failure (ticket #43; previously "no change from baseline within the
    // rotate budget" implied sign-out from rotation alone).
    throw new AuthenticationError(
      `Session for profile '${profile}' confirmed signed out server-side by the live session check (rotation could not refresh ${PSIDTS_COOKIE_NAME}). Run 'gemiterm auth' to re-authenticate.`,
      { profileName: profile, sessionState: "dead" },
    );
  }

  private async rearmSession(profile: string): Promise<ArmedSession> {
    try {
      return await this.deps.rearm(profile);
    } catch (err) {
      if (err instanceof AuthenticationError) {
        throw err;
      }
      throw new AuthenticationError(
        `Session re-arm failed for profile '${profile}' (${err instanceof Error ? err.message : String(err)}). Run 'gemiterm auth' to re-authenticate.`,
      );
    }
  }
}
