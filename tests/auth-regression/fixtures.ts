// Jar-shape registry for the auth-regression suite (fix-4, design.md D2).
// Shapes derive from docs/cookie-ablation-findings.md — NOT from production
// code — so a production regression cannot redefine the fixtures.
import type { Cookie } from "../../src/core/types.ts";

type Clock = () => Date;

function cookie(
  name: string,
  value: string,
  domain = ".google.com",
  expires?: number,
): Cookie {
  const now = Math.floor(Date.now() / 1000);
  return {
    name,
    value,
    domain,
    path: "/",
    expires: expires ?? now + 365 * 24 * 60 * 60,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

// The identity family: individually droppable (ablation P1/P2) but always captured.
const IDENTITY_FAMILY = [
  cookie("__Secure-1PSID", "identity-psid"),
  cookie("SID", "identity-sid"),
  cookie("HSID", "identity-hsid"),
  cookie("SSID", "identity-ssid"),
  cookie("APISID", "identity-apisid"),
  cookie("SAPISID", "identity-sapisid"),
];

// SIDCC family: minted/rotated server-side alongside the session.
const SIDCC_FAMILY = [
  cookie("SIDCC", "sidcc-value"),
  cookie("__Secure-1PSIDCC", "secure1psidcc-value"),
  cookie("__Secure-3PSIDCC", "secure3psidcc-value"),
];

// Identity-service + other .google.com cookies from the validated 41-cookie shape.
const GOOGLE_FAMILY = [
  cookie("ACCOUNT_CHOOSER", "account-chooser-value"),
  cookie("LSID", "lsid-value"),
  cookie("NID", "nid-value"),
  cookie("1P_JAR", "1pjar-value"),
  cookie("CONSENT", "consent-value"),
];

const YOUTUBE_FAMILY = [
  cookie("VISITOR_INFO1_LIVE", "visitor-info-value", ".youtube.com"),
  cookie("YSC", "ysc-value", ".youtube.com"),
  cookie("PREF", "pref-value", ".youtube.com"),
];

const ACCOUNTS_FAMILY = [
  cookie("GAPS", "gaps-value", "accounts.google.com"),
  cookie("OTZ", "otz-value", "accounts.google.com"),
];

function psidtsPair(psidtsValue: string): Cookie[] {
  return [
    cookie("__Secure-1PSIDTS", psidtsValue),
    cookie("__Secure-3PSIDTS", `${psidtsValue}-3`),
  ];
}

/** The validated fresh 41-cookie-class shape: every family, future expiry. */
export function freshFullJar(clock: Clock = () => new Date()): Cookie[] {
  const psidts = `psidts-fresh-${clock().getTime()}`;
  return [
    ...IDENTITY_FAMILY,
    ...SIDCC_FAMILY,
    ...psidtsPair(psidts),
    ...GOOGLE_FAMILY,
    ...YOUTUBE_FAMILY,
    ...ACCOUNTS_FAMILY,
  ];
}

/**
 * Same shape as freshFullJar, but the PSIDTS family carries a value aged
 * 30 minutes behind `clock` — server-side supersession shape (ablation P2:
 * shape identical, freshness is the failure mode). Identity cookies are
 * byte-identical to freshFullJar's.
 */
export function staleFullJar(clock: Clock = () => new Date()): Cookie[] {
  const aged = new Date(clock().getTime() - 30 * 60 * 1000);
  const psidts = `psidts-stale-${aged.getTime()}`;
  return [
    ...IDENTITY_FAMILY,
    ...SIDCC_FAMILY,
    ...psidtsPair(psidts),
    ...GOOGLE_FAMILY,
    ...YOUTUBE_FAMILY,
    ...ACCOUNTS_FAMILY,
  ];
}

/** Tokens-shaped jar for the phantom scenario: fresh PSIDTS, identity family present. */
export function phantomShapedJar(clock: Clock = () => new Date()): Cookie[] {
  const psidts = `psidts-phantom-${clock().getTime()}`;
  return [
    ...IDENTITY_FAMILY,
    ...SIDCC_FAMILY,
    ...psidtsPair(psidts),
    ...GOOGLE_FAMILY,
  ];
}

/** Dead shape: no tier-1 or companion cookie names at all — anonymous, signed-out. */
export function deadJar(): Cookie[] {
  return [cookie("CONSENT", "YES+cb"), cookie("1P_JAR", "dead-1pjar"), cookie("OTZ", "dead-otz", "accounts.google.com")];
}

/**
 * The historical "bug jar": exactly the PSID/PSIDTS pair on .google.com and
 * .youtube.com. Works-when-fresh / fails-when-superseded — kept so that
 * behavior stays pinned (ablation P1: shape was never the problem).
 */
export function trimmedFourCookieJar(): Cookie[] {
  const psidts = `psidts-trimmed-${Date.now()}`;
  return [
    cookie("__Secure-1PSID", "trimmed-psid", ".google.com"),
    cookie("__Secure-1PSIDTS", psidts, ".google.com"),
    cookie("__Secure-1PSID", "trimmed-psid", ".youtube.com"),
    cookie("__Secure-1PSIDTS", psidts, ".youtube.com"),
  ];
}

// ---------------------------------------------------------------------------
// Post-2026-11-20 shapes (issue #40, spec #38; live ablation 2026-12-05,
// research notes /tmp/opencode/auth-research-notes.md §2). The rows encode the
// ablation table, not production code: host-only OSID on gemini.google.com is
// the new hard requirement; PSIDTS is waivable while the secondary binding is
// complete and unexpired. All values are synthetic.* markers — never real
// cookie values (pinned by invariant-post-nov-fixtures.test.ts).
// ---------------------------------------------------------------------------

const POST_NOV_TTL_SECONDS = 180 * 24 * 60 * 60; // "expires far future"
const EXPIRED_AGE_SECONDS = 24 * 60 * 60; // binding rows with past expiries

function synthetic(
  name: string,
  marker: string,
  domain: string,
  expires: number,
): Cookie {
  return cookie(name, `synthetic.${marker}`, domain, expires);
}

/**
 * Ablation row 1 — the full modern jar (spec #38 T2):
 * SID + __Secure-1PSID + __Secure-1PSIDTS + APISID + SAPISID + SIDCC on
 * .google.com, host-only OSID on gemini.google.com (the 2026-11-20
 * requirement), bare LSID on accounts.google.com, and a .youtube.com
 * __Secure-1PSIDTS row so the historical scope trap stays represented.
 */
export function postNovFullJar(clock: Clock = () => new Date()): Cookie[] {
  const farFuture = Math.floor(clock().getTime() / 1000) + POST_NOV_TTL_SECONDS;
  return [
    synthetic("SID", "sid.value", ".google.com", farFuture),
    synthetic("__Secure-1PSID", "1psid.value", ".google.com", farFuture),
    synthetic("__Secure-1PSIDTS", "1psidts.value", ".google.com", farFuture),
    synthetic("APISID", "apisid.value", ".google.com", farFuture),
    synthetic("SAPISID", "sapisid.value", ".google.com", farFuture),
    synthetic("SIDCC", "sidcc.value", ".google.com", farFuture),
    synthetic("OSID", "osid.value", "gemini.google.com", farFuture),
    synthetic("LSID", "lsid.value", "accounts.google.com", farFuture),
    // Scope trap: a youtube-scoped PSIDTS row is NOT routable to gemini
    // (findRoutableCookieValue must prefer the .google.com row).
    synthetic("__Secure-1PSIDTS", "1psidts.youtube.value", ".youtube.com", farFuture),
  ];
}

/**
 * Ablation row 2 — postNovFullJar minus every PSIDTS row (the youtube trap row
 * goes too). Under the post-Nov policy this jar is VALID: the secondary
 * binding (OSID, or APISID+SAPISID+bare LSID) is complete and unexpired, so
 * PSIDTS is waived. T3's validator gate must accept this shape.
 */
export function bindingOnlyNoPsidtsJar(clock: Clock = () => new Date()): Cookie[] {
  return postNovFullJar(clock).filter((c) => !c.name.includes("PSIDTS"));
}

/**
 * Ablation rows 3/6 — postNovFullJar minus the OSID row. Under the post-Nov
 * policy this jar FAILS tier-1: bare host-only OSID on gemini.google.com is
 * the required one (keeping __Secure-OSID while dropping OSID still 302s).
 */
export function noOsidJar(clock: Clock = () => new Date()): Cookie[] {
  return postNovFullJar(clock).filter((c) => c.name !== "OSID");
}

/**
 * T7 fallback fixture (ticket #45): postNovFullJar minus `SID`, the one
 * rotateEligible precondition the full jar cannot lose another way. L1
 * classifies this jar ineligible WITHOUT any network call, which is exactly
 * the L1-failure shape whose L3 browser fallback the demotion invariant
 * drives.
 */
export function noSidJarForIneligibleL1(clock: Clock = () => new Date()): Cookie[] {
  return postNovFullJar(clock).filter((c) => c.name !== "SID");
}

/**
 * Policy row (spec #38 Solution, conditional PSIDTS) — binding rows
 * (APISID/SAPISID/LSID/OSID) carry past expiries and there is no PSIDTS to
 * fall back on. Under the post-Nov policy this jar FAILS tier-1: PSIDTS is
 * required when the binding is not live. Identity rows (SID, __Secure-1PSID)
 * stay far-future so binding expiry is the ONLY failure cause.
 */
export function expiredBindingJar(clock: Clock = () => new Date()): Cookie[] {
  const now = Math.floor(clock().getTime() / 1000);
  const farFuture = now + POST_NOV_TTL_SECONDS;
  const past = now - EXPIRED_AGE_SECONDS;
  return [
    synthetic("SID", "sid.value", ".google.com", farFuture),
    synthetic("__Secure-1PSID", "1psid.value", ".google.com", farFuture),
    synthetic("OSID", "osid.value", "gemini.google.com", past),
    synthetic("APISID", "apisid.value", ".google.com", past),
    synthetic("SAPISID", "sapisid.value", ".google.com", past),
    synthetic("LSID", "lsid.value", "accounts.google.com", past),
  ];
}