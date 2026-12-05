export const GEMINI_APP_URL = "https://gemini.google.com/app";

// The browser UA every gemiterm HTTP probe sends (init GET, RotateCookies).
// One constant so the probe surfaces cannot drift apart: session-classifier.ts
// and rotation-client.ts both import it. Live-validated 2026-12-05: Google
// accepts this Chrome-family UA on accounts.google.com/RotateCookies.
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export const PSID_COOKIE_NAME = "__Secure-1PSID";
export const PSIDTS_COOKIE_NAME = "__Secure-1PSIDTS";
export const SID_COOKIE_NAME = "SID";

// Secondary-binding anchors (spec #38, ticket #39 — notebooklm-py #2534 port,
// live-validated 2026-12-05). Google's 2026-11-20 change makes host-only OSID
// on the app host a tier-1 requirement, and makes __Secure-1PSIDTS optional
// while a secondary binding is complete and unexpired. The binding is complete
// via OSID alone, or via the APISID+SAPISID pair together with bare LSID
// (notebooklm-py #1977: the pair without LSID fails). __Secure-OSID and
// __Host-1PLSID/3PLSID do NOT substitute. The warn-set below deliberately
// keeps its pre-existing semantics — OSID/LSID awareness lives in
// src/auth/cookie-policy.ts, not in COMPANION_COOKIE_NAMES.
export const OSID_COOKIE_NAME = "OSID";
export const OSID_REQUIRED_DOMAIN = "gemini.google.com";
export const SECURE_OSID_COOKIE_NAME = "__Secure-OSID";
export const SECONDARY_BINDING_TRIPLE_NAMES = ["APISID", "SAPISID", "LSID"] as const;
export const SECONDARY_BINDING_PAIR_NAMES = ["APISID", "SAPISID"] as const;

export const COMPANION_COOKIE_NAMES = [
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "SIDCC",
  "NID",
] as const;

// Per ablation §6.2 (docs/auth-cookie-lifecycle.md): token presence is decided
// by value extraction, not by key-name substring. Gemini's signed-out init
// HTML embeds the keys with empty values (e.g. `"cfb2h":""`), so a substring
// scan mis-reads a fully signed-out page as token-bearing. Each pattern
// matches `/"<token>":\s*"(.*?)"/`; presence requires at least one non-empty
// capture group 1 (fix-6). The pattern is built from the `token` field so the
// name and the regex literal cannot drift apart.
const INIT_TOKEN_NAMES = ["SNlM0e", "cfb2h", "FdrFJe"] as const;

export const INIT_TOKEN_EXTRACTION = INIT_TOKEN_NAMES.map((token) => ({
  token,
  pattern: new RegExp(`"${token}":\\s*"(.*?)"`),
}));

export function hasAnyExtractedInitToken(html: string): boolean {
  return INIT_TOKEN_EXTRACTION.some(({ pattern }) => {
    const match = pattern.exec(html);
    return match !== null && match[1].length > 0;
  });
}

const GOOGLE_DOMAIN_SUFFIXES = [".google.com", ".youtube.com", "accounts.google.com"] as const;

export function isAllowedGeminiDomain(domain: string): boolean {
  const normalized = domain.startsWith(".") ? domain.slice(1) : domain;
  return GOOGLE_DOMAIN_SUFFIXES.some((suffix) => {
    const bare = suffix.startsWith(".") ? suffix.slice(1) : suffix;
    return normalized === bare || normalized.endsWith(`.${bare}`);
  });
}

export function filterToGeminiDomains<T extends { domain: string }>(cookies: T[]): T[] {
  return cookies.filter((c) => isAllowedGeminiDomain(c.domain));
}
