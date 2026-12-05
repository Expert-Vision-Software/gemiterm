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
