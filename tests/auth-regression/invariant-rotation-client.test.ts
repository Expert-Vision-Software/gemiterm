// Invariant: rotation-client (L1 HTTP RotateCookies rung, spec #38 ticket #42).
// Pins the 2026-12-05 live-validated wire doctrine at the on-disk/observable
// seams:
//   1. Eligibility gates BEFORE any network call (rotateEligible).
//   2. Withheld rotation (2xx, no minted routable PSIDTS) is NOT an error and
//      persists nothing — Google may withhold; never a liveness verdict
//      (doc Appendix A3 / anti-pattern 3: RotateCookies-as-validity-oracle is
//      banned).
//   3. HTTP 401 is definitive (DBSC-challenged): typed shape callers must
//      respect (stop retrying L1, fall through to L3).
//   4. The OSID/__Secure-OSID strip is REQUEST-JAR COMPOSITION for the
//      accounts.google.com POST only — the STORED jar keeps every row.
//   5. Persistence goes through CookieStore CAS and never clobbers a sibling
//      writer's fresher rows (same-identity sibling wins; different-identity
//      siblings survive).
//   6. HTTP 400 (wire drift) is deliberately NOT browser-fallback-worthy —
//      the L3 trigger set excludes it (review ruling 2026-12-05, spec #38
//      finding (b)①).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import type { Cookie } from "../../src/core/types.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { RotationClient, browserFallbackWorthy } from "../../src/auth/rotation-client.ts";
import { deadJar, postNovFullJar } from "./fixtures.ts";
import { TEST_DIR, setupIsolation, teardownIsolation } from "./harness.ts";

beforeEach(setupIsolation);
afterEach(teardownIsolation);

const jarPath = (profile: string) => join(TEST_DIR, "profiles", profile, "storage_state.json");

function writeJar(profile: string, cookies: Cookie[]): void {
  mkdirSync(join(TEST_DIR, "profiles", profile), { recursive: true });
  writeFileSync(jarPath(profile), JSON.stringify({ cookies }, null, 2), "utf-8");
}

function ageJar(profile: string, secondsAgo = 61): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(jarPath(profile), t, t);
}

function readDisk(profile: string): Cookie[] {
  return (JSON.parse(readFileSync(jarPath(profile), "utf-8")).cookies ?? []) as Cookie[];
}

const FUTURE = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

function mintResponse(status: number, psidts: string | null): Response {
  const res = new Response(")]}'\n[[\"identity.hfcr\",600]]", { status });
  const expires = new Date((FUTURE + 600) * 1000).toUTCString();
  const rows: string[] = [`SIDCC=minted-sidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure`];
  if (psidts !== null) {
    rows.unshift(`__Secure-1PSIDTS=${psidts}; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`);
  }
  for (const r of rows) res.headers.append("set-cookie", r);
  return res;
}

function makeFetch(handler: () => Promise<Response>): { calls: { cookieHeader?: string }[]; fetch: typeof fetch } {
  const calls: { cookieHeader?: string }[] = [];
  const fetchFn = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ cookieHeader: (init?.headers as Record<string, string>)?.["Cookie"] });
    return await handler();
  };
  return { calls, fetch: fetchFn as unknown as typeof fetch };
}

describe("auth-regression: rotation-client L1 rung", () => {
  test("eligibility gates before the network: an SID-less jar fires no POST", async () => {
    writeJar("p", deadJar());
    ageJar("p");
    const { calls, fetch } = makeFetch(async () => {
      throw new Error("network must not be reached for an ineligible jar");
    });
    const client = new RotationClient({ fetch, cookieStore: new CookieStore() });

    const result = await client.rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.ineligible).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("withheld rotation is not an error and persists nothing (anti-pattern 3)", async () => {
    writeJar("p", postNovFullJar());
    ageJar("p");
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetch(async () => mintResponse(200, null));
    const client = new RotationClient({ fetch, cookieStore: new CookieStore() });

    const result = await client.rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.withheld).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.definitive).toBeUndefined();
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });

  test("401 is definitive: typed shape, nothing persisted", async () => {
    writeJar("p", postNovFullJar());
    ageJar("p");
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetch(async () => mintResponse(401, null));
    const client = new RotationClient({ fetch, cookieStore: new CookieStore() });

    const result = await client.rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.definitive).toBe(true);
    expect(result.withheld).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.minted).toBeUndefined();
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });

  // Review ruling 2026-12-05 (spec #38 finding (b)①), pinned next to the
  // withheld/definitive shape pins above: the 400 branch resolves to a
  // FLAG-LESS {rotated:false} (wire drift — the endpoint rejected this
  // client's payload contract), and browserFallbackWorthy must therefore
  // exclude it from the L3 trigger set. The browser rung cannot repair a
  // wire-contract change, and live sessions are protected by recovery's
  // classifier verdict rung. `withheld` (2xx, no mint) stays fallback-worthy:
  // the jar is contract-valid and the validated L3 resurrect path may still
  // apply. If a future change makes 400s open browsers, this pin must be
  // re-litigated against docs/auth-cookie-lifecycle.md §5.1 first.
  test("HTTP 400 (flag-less no-heal) is deliberately NOT browser-fallback-worthy", () => {
    expect(browserFallbackWorthy({ rotated: false })).toBe(false);
    // Contrast: the shared failure set still triggers the browser rung.
    expect(browserFallbackWorthy({ rotated: false, withheld: true })).toBe(true);
    expect(browserFallbackWorthy({ rotated: false, definitive: true })).toBe(true);
    expect(browserFallbackWorthy({ rotated: false, ineligible: true })).toBe(true);
    expect(browserFallbackWorthy({ rotated: false, error: new Error("x") as never })).toBe(true);
    // Guard shapes stay excluded.
    expect(browserFallbackWorthy({ rotated: false, rateLimited: true })).toBe(false);
    expect(browserFallbackWorthy({ rotated: false, inFlight: true })).toBe(false);
  });

  test("OSID strip is request composition only: POST header lacks OSID rows, STORED jar keeps them", async () => {
    const jar = [
      ...postNovFullJar(),
      { name: "__Secure-OSID", value: "secure-osid-value", domain: "gemini.google.com", path: "/", expires: FUTURE, httpOnly: true, secure: true, sameSite: "Lax" } as Cookie,
    ];
    writeJar("p", jar);
    ageJar("p");
    const { calls, fetch } = makeFetch(async () => mintResponse(200, "minted-psidts"));
    const client = new RotationClient({ fetch, cookieStore: new CookieStore() });

    const result = await client.rotate("p");

    expect(result.rotated).toBe(true);
    expect(calls.length).toBe(1);
    const cookieHeader = calls[0].cookieHeader ?? "";
    expect(cookieHeader).not.toContain("OSID=");
    expect(cookieHeader).not.toContain("osid.value");
    expect(cookieHeader).not.toContain("secure-osid-value");
    expect(cookieHeader).toContain("LSID=");
    expect(cookieHeader).toContain("SID=");

    const disk = readDisk("p");
    expect(disk.find((c) => c.name === "OSID")?.value).toBe("synthetic.osid.value");
    expect(disk.find((c) => c.name === "__Secure-OSID")?.value).toBe("secure-osid-value");
    expect(disk.find((c) => c.name === "__Secure-1PSIDTS" && c.domain === ".google.com")?.value).toBe("minted-psidts");
  });

  test("CAS merge never clobbers a sibling writer: same-identity sibling wins, other identities survive", async () => {
    writeJar("p", postNovFullJar());
    ageJar("p");
    const store = new CookieStore();

    let releaseMint!: () => void;
    const gate = new Promise<Response>((resolve) => {
      releaseMint = () => resolve(mintResponse(200, "minted-psidts"));
    });
    const fetchFn = async (): Promise<Response> => await gate;
    const client = new RotationClient({ fetch: fetchFn as unknown as typeof fetch, cookieStore: store });

    const pending = client.rotate("p");

    // A sibling process (browser refresher / another rotator) lands a fresher
    // jar while our POST is on the wire: new OSID value + fresh PSIDTS.
    const siblingJar = postNovFullJar().map((c) =>
      c.name === "OSID" ? { ...c, value: "sibling-osid" } : c,
    );
    const psidtsRow = siblingJar.find((c) => c.name === "__Secure-1PSIDTS" && c.domain === ".google.com")!;
    psidtsRow.value = "sibling-fresh-psidts";
    await store.saveFullJar("p", siblingJar);

    releaseMint();
    const result = await pending;

    expect(result.rotated).toBe(true);
    const disk = readDisk("p");
    // Same identity (PSIDTS @ .google.com): the sibling's fresher value wins —
    // our mint must not clobber it ("only one side may rotate").
    expect(disk.find((c) => c.name === "__Secure-1PSIDTS" && c.domain === ".google.com")?.value).toBe("sibling-fresh-psidts");
    // Different identity (OSID): the sibling's write survives untouched.
    expect(disk.find((c) => c.name === "OSID")?.value).toBe("sibling-osid");
  });
});
