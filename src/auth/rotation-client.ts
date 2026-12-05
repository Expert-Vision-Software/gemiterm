// The lifecycle doc's planned L1 rung (spec #38, ticket #42): a best-effort
// HTTP RotateCookies POST that mints fresh __Secure-1PSIDTS/__Secure-3PSIDTS
// plus the SIDCC family from accounts.google.com, then merges the minted rows
// into the on-disk jar via CookieStore CAS.
//
// ══════════════════════════════════════════════════════════════════════════
// READ THIS BEFORE TOUCHING THE COMPOSITION CODE BELOW
//
// REQUEST-JAR COMPOSITION — NOT A JAR FILTER. The OSID / __Secure-OSID strip
// in composeRequestJar() builds the outbound Cookie header for THIS POST to
// accounts.google.com and nothing else. It never reads-then-writes, rewrites,
// or filters the stored jar: CookieStore rows keep every name, including the
// OSID rows (this invariant is pinned by
// tests/auth-regression/invariant-rotation-client.test.ts). Host-scoped OSID
// rows are scoped to gemini.google.com and POISON the accounts.google.com
// call (moodRobotics/notebooklm-mcp-server#1; live-validated 2026-12-05,
// research notes §3) — so this one POST must not send them.
//
// Cookie-name filtering of stored jars is BANNED repo-wide (AGENTS.md hard
// rule; docs/auth-cookie-lifecycle.md §7 + Appendix A1: one pattern, three
// historical capture bugs). Capture and persistence filter by DOMAIN only.
// If you are about to generalize the strip below into a jar filter, stop —
// that is the exact regression class the full-jar contract exists to stop.
// ══════════════════════════════════════════════════════════════════════════
//
// NO LIVENESS JUDGMENT. This module performs NO session-liveness assessment
// whatsoever: no classifier calls, no signed-out semantics, no status-code
// verdicts about the session. Rotation outcomes are never a session-validity
// oracle — doc Appendix A3 (anti-pattern 3) bans that reading outright, and
// the ledger's 2026-08-09 entry records a valid session killed by exactly
// this conflation. Liveness belongs exclusively to session-classifier.ts
// (init GET + listChats). A withheld rotation is "no heal", not "dead"; a
// 401 is "DBSC-challenged, stop retrying L1", not "API death".
//
// Wire contract (live-validated 2026-12-05 on profile evs-diegohb, research
// notes §3): POST https://accounts.google.com/RotateCookies,
// Content-Type + Origin + browser UA, body exactly `[0,"-0000000000000000000"]`
// (valid JSON — notebooklm-py's `[000,…]` sentinel is invalid strict JSON and
// now gets HTTP 400), 15 s timeout, redirects followed. Success requires a
// minted, gemini-routable, unexpired __Secure-1PSIDTS among the response
// cookies (2xx without one = Google withheld the mint = {withheld:true}).
import type { Cookie } from "../core/types.ts";
import { RotationRequestError } from "../core/errors.ts";
import {
  BROWSER_USER_AGENT,
  GEMINI_APP_URL,
  isAllowedGeminiDomain,
  OSID_COOKIE_NAME,
  PSIDTS_COOKIE_NAME,
  SECURE_OSID_COOKIE_NAME,
} from "./auth-constants.ts";
import { rotateEligible } from "./cookie-policy.ts";
import { isRoutableTo } from "./cookie-validation.ts";
import { CookieStore } from "./cookie-store.ts";
import { getProfilePath } from "../infrastructure/path-utils.ts";
import { Logger } from "../infrastructure/logger.ts";

export const ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";
export const ROTATE_COOKIES_BODY = '[0,"-0000000000000000000"]';
export const ROTATE_COOKIES_TIMEOUT_MS = 15_000;

// Client-side rotation floor (docs §5.4): don't fire two POSTs within a
// minute (429 avoidance). Keyed on the jar mtime — the keepalive/refresh
// cadence writes the jar, so a fresh mtime means a rotation just happened.
export const ROTATION_FLOOR_MS = 60_000;

// The rows the endpoint mints on success (live-validated 2026-12-05); only
// these are ever merged back into the stored jar.
export const MINTED_COOKIE_NAMES = [
  "__Secure-1PSIDTS",
  "__Secure-3PSIDTS",
  "SIDCC",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
] as const;

const MINTED_NAME_SET = new Set<string>(MINTED_COOKIE_NAMES);

/**
 * The result of a best-effort rotation attempt. NEVER a liveness verdict —
 * see the module docstring (anti-pattern 3). Flags are orthogonal:
 * exactly one of `minted` / `withheld` / `definitive` / `ineligible` /
 * `rateLimited` / `inFlight` / `error` explains a `rotated:false` result.
 */
export interface RotationResult {
  rotated: boolean;
  /** The minted PSIDTS+SIDCC-family rows parsed from Set-Cookie (success only). */
  minted?: Cookie[];
  /** HTTP 2xx without a minted routable PSIDTS — Google withheld; not an error. */
  withheld?: boolean;
  /** HTTP 401 — DBSC-challenged session; callers must not retry L1 (fall through to L3). */
  definitive?: boolean;
  /** rotateEligible failed on the jar — no network call was made. */
  ineligible?: boolean;
  /** Jar mtime younger than the 60 s floor — skipped without a POST. */
  rateLimited?: boolean;
  /** Another caller in this process already holds the profile's rotation. */
  inFlight?: boolean;
  /** Best-effort failure (network/timeout/unreadable jar/unexpected status). Never thrown. */
  error?: RotationRequestError;
}

export interface RotationClientDeps {
  /** Injectable fetch — tests must never touch the network. Defaults to global fetch. */
  fetch?: typeof fetch;
  cookieStore?: CookieStore;
  logger?: Logger;
  now?: () => number;
  timeoutMs?: number;
  floorMs?: number;
}

/**
 * Whether an L1 `rotated:false` result should fall through to the L3 browser
 * rung (spec #38, decision D1, tickets #43/#45). The set mirrors the failure
 * modes a browser page load could fix: ineligible (no POST ever fired),
 * withheld (2xx, no mint), definitive (401, DBSC-challenged), best-effort
 * error. Guard shapes — `rateLimited` (a rotation just landed; the fresh
 * mtime proves it) and `inFlight` (another caller owns this process's POST) —
 * are NOT browser-worthy: both mean "recently handled or still running", and
 * routine staleness must never open a browser (T7 demotion). Shared by the
 * recovery ladder, the detached runner, the keepalive, and manual refresh so
 * the trigger set cannot drift between sites.
 *
 * HTTP 400 is DELIBERATELY excluded (review ruling 2026-12-05, spec #38
 * finding (b)①): the 400 branch resolves to a flag-less `{rotated:false}`
 * — wire drift, the endpoint rejecting this client's payload contract
 * (body/headers). A browser page load cannot repair a contract change on
 * Google's side, so opening L3 for it would burn a browser run per refresh
 * for nothing, and live sessions are already protected by recovery's
 * classifier verdict rung. Contrast `withheld` (2xx, no mint): that IS
 * fallback-worthy — the jar is contract-valid and the validated L3
 * resurrect path may still apply. Pinned by
 * tests/auth-regression/invariant-rotation-client.test.ts.
 */
export function browserFallbackWorthy(result: RotationResult): boolean {
  return (
    result.ineligible === true ||
    result.withheld === true ||
    result.definitive === true ||
    result.error !== undefined
  );
}

/** One step of the shared L1-first ladder head ({@link attemptL1} result). */
export interface L1LadderStep {
  /**
   * The L1 result. A contract-violating throw from `rotate` (the client's
   * contract is never-throw) degrades to a typed
   * `{rotated:false, error:RotationRequestError}` so the ladder still
   * continues instead of crashing before the browser rung.
   */
  l1: RotationResult;
  /**
   * Whether the caller should fall through to the L3 browser rung: true on
   * the shared failure set ({@link browserFallbackWorthy}) and on a degraded
   * throw; false on a mint and on the guard shapes (`rateLimited`/`inFlight`
   * — "recently handled or still running", never worth a browser).
   */
  runBrowser: boolean;
}

export interface L1LadderOptions {
  /** Profile name — only used for the degrade error's message text. */
  profile: string;
  /**
   * Site label for the degrade error message, e.g. "Manual refresh" /
   * "Keepalive" (renders as `<label> RotateCookies rung threw for profile
   * '<profile>'`). Existing wording per site is preserved via this label.
   */
  label: string;
  /**
   * Called with the raw contract-violation throw before it is degraded, so
   * each site keeps its own warn log wording.
   */
  onThrow?: (err: unknown) => void;
}

/**
 * The shared L1-first ladder head (spec #38, ticket #45, decision D1; review
 * consolidation 2026-12-05): attempt the fast HTTP mint, degrade a
 * contract-violating throw, and decide the browser fall-through — the logic
 * that was near-verbatim in `CookieSession.refresh`, `RecoveryRung.recover`,
 * `runRefresh`, and `SessionKeepalive.tick`. Sites consume
 * `{l1, runBrowser}` and keep their OWN post-ladder logic (cooldown records,
 * baseline updates, re-arm, recovery's classifier follow-through) — this
 * helper owns only the shared head, and its trigger decisions route through
 * {@link browserFallbackWorthy} so the L3 trigger set cannot drift.
 */
export async function attemptL1(
  rotate: () => Promise<RotationResult>,
  opts: L1LadderOptions,
): Promise<L1LadderStep> {
  let l1: RotationResult;
  try {
    l1 = await rotate();
  } catch (err) {
    opts.onThrow?.(err);
    l1 = {
      rotated: false,
      error: new RotationRequestError(
        `${opts.label} RotateCookies rung threw for profile '${opts.profile}'`,
        err instanceof Error ? err : undefined,
      ),
    };
    return { l1, runBrowser: true };
  }
  return { l1, runBrowser: l1.rotated ? false : browserFallbackWorthy(l1) };
}

// Per-process single-flight claim (docs §5.4 in-flight dedup): concurrent
// callers for one profile share one POST instead of stampeding. Keyed on the
// canonical profile path so two spellings of one profile collapse onto one
// slot. Cross-process coordination stays with the refresh-runner lock.
const inFlightClaims = new Set<string>();

function cookieIdentity(row: Pick<Cookie, "name" | "domain" | "path">): string {
  return `${row.name}|${row.domain}|${row.path}`;
}

/**
 * Parse one Set-Cookie line into a storage row. Attributes follow RFC 6265;
 * a missing Expires means a session row (`expires: -1`, which the loaders
 * read as live). The default domain is the POST's host (host-only semantics
 * for a Set-Cookie without a Domain attribute) — live mints always carry
 * `Domain=.google.com`.
 */
export function parseSetCookieLine(line: string): Cookie | null {
  const segments = line.split(";");
  const pair = segments[0] ?? "";
  const eq = pair.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (name === "") {
    return null;
  }
  let domain = "accounts.google.com";
  let path = "/";
  let expires = -1;
  let httpOnly = false;
  let secure = false;
  for (const segment of segments.slice(1)) {
    const attrEq = segment.indexOf("=");
    const attrName = (attrEq === -1 ? segment : segment.slice(0, attrEq)).trim().toLowerCase();
    const attrValue = attrEq === -1 ? "" : segment.slice(attrEq + 1).trim();
    if (attrName === "domain" && attrValue !== "") {
      domain = attrValue;
    } else if (attrName === "path" && attrValue !== "") {
      path = attrValue;
    } else if (attrName === "expires") {
      const parsed = Date.parse(attrValue);
      if (Number.isFinite(parsed)) {
        expires = Math.floor(parsed / 1000);
      }
    } else if (attrName === "httponly") {
      httpOnly = true;
    } else if (attrName === "secure") {
      secure = true;
    }
  }
  return { name, value, domain, path, expires, httpOnly, secure, sameSite: "Lax" };
}

/**
 * Compose the outbound Cookie header for the RotateCookies POST from storage
 * rows: rows that route to accounts.google.com (the .google.com and
 * accounts.google.com families — SID, HSID, SSID, APISID, SAPISID, SIDCC,
 * LSID, __Secure-1PSID, __Secure-1PSIDTS, …) minus the host-scoped OSID rows.
 *
 * THIS IS REQUEST COMPOSITION, NOT A JAR FILTER — see the module docstring.
 * Returns the header value only; the stored jar is untouched.
 */
export function composeRequestCookieHeader(rows: Cookie[]): string {
  const composed: Cookie[] = [];
  for (const row of rows) {
    if (row.name === OSID_COOKIE_NAME || row.name === SECURE_OSID_COOKIE_NAME) {
      continue; // host-scoped poison for accounts.google.com (moodRobotics#1)
    }
    if (!isRoutableTo(row, ROTATE_COOKIES_URL)) {
      continue; // .youtube.com / gemini.google.com rows do not route here
    }
    composed.push(row);
  }
  return composed.map((row) => `${row.name}=${row.value}`).join("; ");
}

export class RotationClient {
  private readonly fetchImpl: typeof fetch;
  private readonly cookieStore: CookieStore;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly floorMs: number;

  constructor(deps: RotationClientDeps = {}) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.cookieStore = deps.cookieStore ?? new CookieStore();
    this.logger = deps.logger ?? new Logger("auth.rotation-client");
    this.now = deps.now ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? ROTATE_COOKIES_TIMEOUT_MS;
    this.floorMs = deps.floorMs ?? ROTATION_FLOOR_MS;
  }

  /**
   * One best-effort rotation attempt for a profile. Never throws: every
   * failure mode resolves to a typed RotationResult (see the interface doc).
   * Under no circumstance may a caller read `rotated:false` as "session
   * dead" — that judgment belongs to the session classifier alone.
   */
  async rotate(profile: string): Promise<RotationResult> {
    const claimKey = getProfilePath(profile);
    if (inFlightClaims.has(claimKey)) {
      return { rotated: false, inFlight: true };
    }
    inFlightClaims.add(claimKey);
    try {
      return await this.rotateUnderClaim(profile);
    } finally {
      inFlightClaims.delete(claimKey);
    }
  }

  private async rotateUnderClaim(profile: string): Promise<RotationResult> {
    const mtime = await this.cookieStore.getJarMtime(profile);
    if (mtime !== null) {
      // Clamp at zero: a future mtime (clock skew) counts as age 0 = fresh,
      // so the guard degrades to "skip this run" instead of wedging.
      const ageMs = Math.max(0, this.now() - mtime.getTime());
      if (ageMs < this.floorMs) {
        return { rotated: false, rateLimited: true };
      }
    }

    let loaded;
    try {
      loaded = await this.cookieStore.load(profile);
    } catch (cause) {
      return {
        rotated: false,
        error: new RotationRequestError(
          `RotateCookies skipped for profile '${profile}': no readable stored jar`,
          cause,
        ),
      };
    }

    // Eligibility gate BEFORE firing (cookie-policy.ts): SID plus a rotatable
    // binding anchor among the allowed-domain rows (domain-only selection,
    // per the full-jar contract). No POST otherwise.
    const allowedDomainNames = new Set(
      loaded.cookies
        .filter((row) => typeof row.domain === "string" && isAllowedGeminiDomain(row.domain))
        .map((row) => row.name),
    );
    if (!rotateEligible(allowedDomainNames)) {
      return { rotated: false, ineligible: true };
    }

    const cookieHeader = composeRequestCookieHeader(loaded.cookies);
    let response: Response;
    try {
      response = await this.fetchImpl(ROTATE_COOKIES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://accounts.google.com",
          "User-Agent": BROWSER_USER_AGENT,
          Cookie: cookieHeader,
        },
        body: ROTATE_COOKIES_BODY,
        redirect: "follow",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      // Best-effort: timeout (AbortSignal) and network failures are swallowed
      // into a typed result — never thrown at callers, never a verdict.
      this.logger.warn(
        `RotateCookies POST failed for profile '${profile}' (best-effort, will not retry here): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
      return { rotated: false, error: new RotationRequestError(`RotateCookies POST failed for profile '${profile}'`, cause) };
    }

    const minted: Cookie[] = [];
    for (const line of response.headers.getSetCookie()) {
      const parsed = parseSetCookieLine(line);
      if (parsed !== null && MINTED_NAME_SET.has(parsed.name)) {
        minted.push(parsed);
      }
    }

    if (response.status >= 200 && response.status < 300) {
      const routableMint = minted.find(
        (row) => row.name === PSIDTS_COOKIE_NAME && isRoutableTo(row, GEMINI_APP_URL),
      );
      if (routableMint === undefined) {
        // Withheld mint: Google may decline to rotate (docs §5.3). No heal —
        // and expressly NOT an error and NOT a liveness verdict (A3).
        this.logger.debug(
          `RotateCookies 2xx withheld the PSIDTS mint for profile '${profile}' — treated as no-heal, jar untouched`,
        );
        return { rotated: false, withheld: true };
      }
      await this.persistMinted(profile, loaded, minted);
      return { rotated: true, minted };
    }

    if (response.status === 401) {
      // Definitive: DBSC-challenged session. Retrying L1 is pointless; the
      // caller falls through to the L3 browser rung. Still not a liveness
      // verdict — the classifier owns that.
      this.logger.debug(
        `RotateCookies 401 for profile '${profile}' — definitive (DBSC-challenged); caller must fall through to L3`,
      );
      return { rotated: false, definitive: true };
    }

    if (response.status === 400) {
      // Wire-drift signal: the sentinel-era body or header contract changed.
      // Treated exactly like a withheld mint (no-heal, non-fatal) but logged
      // loudly so the drift gets noticed.
      this.logger.warn(
        `RotateCookies 400 for profile '${profile}' — wire drift signal (expected the [0,"-0000000000000000000"] JSON contract); treated as withheld-equivalent no-heal`,
      );
      return { rotated: false };
    }

    return {
      rotated: false,
      error: new RotationRequestError(`RotateCookies responded HTTP ${response.status} for profile '${profile}'`),
    };
  }

  /**
   * Merge minted rows into the stored jar through CookieStore CAS on
   * identity (name, domain, path). Only rows whose value actually differs
   * from the loaded jar are targets — and the FULL merged jar is what gets
   * saved (the CAS seam treats absent rows as tombstones), so sibling rows
   * can never be clobbered or dropped. Supersession doctrine: a rotated
   * PSIDTS supersedes the old value server-side, so it MUST be persisted or
   * the jar goes stale under its own rotation (research notes §3).
   */
  private async persistMinted(profile: string, loaded: { cookies: Cookie[]; snapshot: Map<string, string> }, minted: Cookie[]): Promise<void> {
    const jarValues = new Map(loaded.cookies.map((row) => [cookieIdentity(row), row.value]));
    const changed = new Map<string, Cookie>();
    for (const row of minted) {
      if (jarValues.get(cookieIdentity(row)) !== row.value) {
        changed.set(cookieIdentity(row), row);
      }
    }
    if (changed.size === 0) {
      return;
    }
    const merged: Cookie[] = loaded.cookies.map((row) => changed.get(cookieIdentity(row)) ?? row);
    for (const row of changed.values()) {
      if (!jarValues.has(cookieIdentity(row))) {
        merged.push(row);
      }
    }
    await this.cookieStore.save(profile, merged, loaded.snapshot);
  }
}
