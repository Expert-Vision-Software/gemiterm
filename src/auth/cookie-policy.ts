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
