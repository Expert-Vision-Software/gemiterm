// The single shared cookie-requirement policy (spec #38, ticket #39).
//
// Port of notebooklm-py cookie_policy.py @d6344c73 (#2534), adapted to
// Gemini's live-validated rules (research notes 2026-12-05 §2/§4). Every
// cookie-requirement decision — validator gate, login capture gate, status
// reporting, recovery preconditions — must route through these pure
// predicates so the surfaces cannot drift apart.
//
// Rules:
//   - Tier 1 (always required): __Secure-1PSID, SID, and OSID scoped to
//     gemini.google.com (Google's 2026-11-20 change).
//   - Tier 1 conditional: __Secure-1PSIDTS is required only while the
//     secondary binding is incomplete or expired; a live binding waives it.
//   - Secondary binding complete = OSID present, OR APISID+SAPISID together
//     with bare LSID (notebooklm-py #1977: the pair alone fails).
//   - RotateCookies POST eligibility (deliberately weaker — no LSID
//     conjunct): SID plus OSID or APISID+SAPISID.
//
// Pure module: no fs/path/os, no storage, no network. These are requirement
// predicates, not jar filters — cookie-name filtering of jars stays banned
// (AGENTS.md); capture/persistence still filter by domain only.
import type { Cookie } from "../core/types.ts";
import {
  OSID_COOKIE_NAME,
  OSID_REQUIRED_DOMAIN,
  PSIDTS_COOKIE_NAME,
  PSID_COOKIE_NAME,
  SECONDARY_BINDING_PAIR_NAMES,
  SECONDARY_BINDING_TRIPLE_NAMES,
  SID_COOKIE_NAME,
} from "./auth-constants.ts";

/**
 * Whether the cookie names present form a complete secondary binding:
 * `OSID`, or `APISID`+`SAPISID` together with bare `LSID`.
 *
 * Deliberately name-only and domain-blind: the binding spans hosts (app-host
 * OSID, accounts-host LSID) because the auth flow does, so restricting the
 * check to what routes to one host would reject working profiles
 * (notebooklm-py #2534 rationale).
 */
export function hasValidSecondaryBinding(names: Set<string>): boolean {
  if (names.has(OSID_COOKIE_NAME)) {
    return true;
  }
  return SECONDARY_BINDING_TRIPLE_NAMES.every((name) => names.has(name));
}

/**
 * Whether a row counts as unexpired for binding liveness. Expiry is read the
 * way `isRoutableTo` (cookie-validation.ts) reads it: epoch seconds, where
 * `expires <= 0` — or an absent field — means a session cookie and counts as
 * live. Rows are loaded from JSON storage, so the field is validated at
 * runtime: a malformed / non-numeric expiry means the row does NOT count
 * (never "counts as expired and silently ignored" — a row we cannot read is
 * not evidence of a live binding).
 */
function rowIsUnexpired(row: Cookie): boolean {
  const expires: unknown = (row as Partial<Cookie>).expires;
  if (expires === undefined || expires === null) {
    return true;
  }
  const parsed =
    typeof expires === "number"
      ? expires
      : typeof expires === "string" && expires.trim() !== ""
        ? Number(expires)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return false;
  }
  if (parsed <= 0) {
    return true;
  }
  return parsed * 1000 > Date.now();
}

/**
 * Whether the unexpired rows hold a complete secondary binding. With one,
 * `__Secure-1PSIDTS` is optional (spec #38 ablation row 2), so it need not be
 * present — let alone routable. Rows we cannot read (non-object shapes, or a
 * missing/empty name) are skipped rather than counted.
 */
export function secondaryBindingIsLive(rows: Cookie[]): boolean {
  const unexpired = new Set<string>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null) {
      continue;
    }
    if (typeof row.name !== "string" || row.name === "") {
      continue;
    }
    if (!rowIsUnexpired(row)) {
      continue;
    }
    unexpired.add(row.name);
  }
  return hasValidSecondaryBinding(unexpired);
}

/**
 * Whether the jar holds the tier-1 OSID: name exactly `OSID`, domain
 * `gemini.google.com` (host-only in real jars). A names-only set cannot
 * express the domain half, so this is row/domain-aware whenever rows are
 * available; the name-only fallback (no rows) accepts bare `OSID` presence in
 * the name set and is best-effort only — callers that hold storage rows
 * should always pass them. Exported for the login capture gate, which polls
 * raw browser rows and must apply the identical domain rule (spec #38,
 * ticket #44).
 *
 * Tier-1 presence is deliberately expiry-agnostic (matching the name-only
 * PSID/SID presence checks and notebooklm-py's minimum-required-set
 * semantics); expiry awareness lives exclusively in the PSIDTS waiver via
 * {@link secondaryBindingIsLive}.
 */
export function hasRequiredOsid(names: Set<string>, rows?: Cookie[]): boolean {
  if (rows === undefined) {
    return names.has(OSID_COOKIE_NAME);
  }
  return rows.some((row) => {
    if (typeof row !== "object" || row === null || row.name !== OSID_COOKIE_NAME) {
      return false;
    }
    const domain = typeof row.domain === "string" ? row.domain : "";
    const attribute = domain.startsWith(".") ? domain.slice(1) : domain;
    return attribute === OSID_REQUIRED_DOMAIN;
  });
}

/**
 * The required cookies a jar lacks. Tier 1: `__Secure-1PSID`, `SID`, and
 * `OSID` @ `gemini.google.com` (see {@link hasRequiredOsid} for the name-only
 * caveat). `__Secure-1PSIDTS` is reported missing only when it is absent AND
 * the secondary binding does not hold: name-only binding completeness when
 * `rows` is omitted, binding liveness over the rows when provided
 * (notebooklm-py #2534 two-variant design: callers without expiry data get
 * the weaker name-only answer).
 */
export function missingRequiredCookies(names: Set<string>, rows?: Cookie[]): Set<string> {
  const missing = new Set<string>();
  if (!names.has(PSID_COOKIE_NAME)) {
    missing.add(PSID_COOKIE_NAME);
  }
  if (!names.has(SID_COOKIE_NAME)) {
    missing.add(SID_COOKIE_NAME);
  }
  if (!hasRequiredOsid(names, rows)) {
    missing.add(OSID_COOKIE_NAME);
  }
  if (!names.has(PSIDTS_COOKIE_NAME)) {
    const bound = rows === undefined ? hasValidSecondaryBinding(names) : secondaryBindingIsLive(rows);
    if (!bound) {
      missing.add(PSIDTS_COOKIE_NAME);
    }
  }
  return missing;
}

/**
 * Whether a RotateCookies POST is worth attempting for this name set: `SID`
 * plus a rotatable binding anchor (`OSID`, or the `APISID`+`SAPISID` pair).
 *
 * Deliberately weaker than {@link hasValidSecondaryBinding}: the LSID
 * conjunct is dropped. Rotation POSTs to accounts.google.com, and whether
 * that hop can itself re-establish the accounts-side session (supplying a
 * missing LSID) has not been ablated — requiring the post-recovery condition
 * before attempting recovery would gate off the rotation that might satisfy
 * it (notebooklm-py #2061 failure shape). The cost of this asymmetry when
 * wrong is one wasted POST; the strict version's cost is a recoverable
 * session left unrecovered.
 */
export function rotateEligible(names: Set<string>): boolean {
  if (!names.has(SID_COOKIE_NAME)) {
    return false;
  }
  if (names.has(OSID_COOKIE_NAME)) {
    return true;
  }
  return SECONDARY_BINDING_PAIR_NAMES.every((name) => names.has(name));
}
