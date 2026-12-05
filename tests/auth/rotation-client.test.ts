import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Cookie } from "../../src/core/types.ts";
import { CookieStore } from "../../src/auth/cookie-store.ts";
import { RotationClient, ROTATE_COOKIES_URL, ROTATE_COOKIES_BODY } from "../../src/auth/rotation-client.ts";
import { RotationRequestError } from "../../src/core/errors.ts";
import { BROWSER_USER_AGENT } from "../../src/auth/auth-constants.ts";
import type { Logger } from "../../src/infrastructure/logger.ts";

const TEST_DIR = join(tmpdir(), "gemiterm-test-rotation-client");

const FUTURE = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

function row(name: string, value: string, domain = ".google.com", expires = FUTURE): Cookie {
  return { name, value, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" };
}

// Jar shaped like the live 2026-12-05 profile (research notes §2): full
// identity family, secondary binding (APISID+SAPISID+LSID), host-only OSID
// rows on gemini.google.com, SIDCC family, and a youtube-scoped PSIDTS trap.
function fullJar(): Cookie[] {
  return [
    row("SID", "identity-sid"),
    row("HSID", "identity-hsid"),
    row("SSID", "identity-ssid"),
    row("APISID", "identity-apisid"),
    row("SAPISID", "identity-sapisid"),
    row("LSID", "lsid-value", "accounts.google.com"),
    row("__Secure-1PSID", "identity-psid"),
    row("__Secure-1PSIDTS", "old-psidts"),
    row("__Secure-3PSIDTS", "old-psidts-3"),
    row("SIDCC", "existing-sidcc"),
    row("__Secure-1PSIDCC", "existing-1psidcc"),
    row("__Secure-3PSIDCC", "existing-3psidcc"),
    row("OSID", "osid-value", "gemini.google.com"),
    row("__Secure-OSID", "secure-osid-value", "gemini.google.com"),
    row("__Secure-1PSIDTS", "psidts-youtube", ".youtube.com"),
  ];
}

function writeJar(profile: string, cookies: Cookie[]): void {
  const dir = join(TEST_DIR, "profiles", profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "storage_state.json"), JSON.stringify({ cookies }, null, 2), "utf-8");
}

function readJar(profile: string): Cookie[] {
  const raw = readFileSync(join(TEST_DIR, "profiles", profile, "storage_state.json"), "utf-8");
  return JSON.parse(raw).cookies as Cookie[];
}

function jarPath(profile: string): string {
  return join(TEST_DIR, "profiles", profile, "storage_state.json");
}

function ageJar(profile: string, secondsAgo = 61): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(jarPath(profile), t, t);
}

function mintedSetCookies(psidts = "minted-psidts"): string[] {
  const expires = new Date((FUTURE + 600) * 1000).toUTCString();
  return [
    `__Secure-1PSIDTS=${psidts}; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
    `__Secure-3PSIDTS=${psidts}-3; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
    `SIDCC=minted-sidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
    `__Secure-1PSIDCC=minted-1psidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
    `__Secure-3PSIDCC=minted-3psidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure; HttpOnly`,
  ];
}

function sidccOnlySetCookies(): string[] {
  const expires = new Date((FUTURE + 600) * 1000).toUTCString();
  return [
    `SIDCC=minted-sidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure`,
    `__Secure-1PSIDCC=minted-1psidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure`,
    `__Secure-3PSIDCC=minted-3psidcc; Path=/; Domain=.google.com; Expires=${expires}; Secure`,
  ];
}

function responseWith(status: number, setCookies: string[]): Response {
  const res = new Response(")]}'\n[[\"identity.hfcr\",600]]", { status });
  for (const c of setCookies) res.headers.append("set-cookie", c);
  return res;
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function makeFetchSpy(
  handler: (call: CapturedCall) => Promise<Response> = async () => responseWith(200, mintedSetCookies()),
): { calls: CapturedCall[]; fetch: typeof fetch } {
  const calls: CapturedCall[] = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    return await handler(calls[calls.length - 1]);
  };
  return { calls, fetch: fetchFn as unknown as typeof fetch };
}

function makeLogger(): Logger & { warn: ReturnType<typeof mock>; debug: ReturnType<typeof mock> } {
  return {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  } as never;
}

beforeEach(() => {
  process.env.GEMITERM_CONFIG_DIR = TEST_DIR;
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  delete process.env.GEMITERM_CONFIG_DIR;
});

function client(deps: Partial<ConstructorParameters<typeof RotationClient>[0]> = {}): RotationClient {
  return new RotationClient({ cookieStore: new CookieStore(), ...deps });
}

describe("RotationClient wire contract", () => {
  test("POSTs the live-validated RotateCookies wire: URL, method, headers, UA, body, redirects, timeout signal", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const { calls, fetch } = makeFetchSpy();
    await client({ fetch }).rotate("p");

    expect(calls.length).toBe(1);
    const { url, init } = calls[0];
    expect(url).toBe(ROTATE_COOKIES_URL);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Origin"]).toBe("https://accounts.google.com");
    expect(headers["User-Agent"]).toBe(BROWSER_USER_AGENT);
    expect(headers["User-Agent"]).toMatch(/Chrome\/\d+/);
    expect(init.body).toBe(ROTATE_COOKIES_BODY);
    expect(init.body).toBe('[0,"-0000000000000000000"]');
    expect(init.redirect).toBe("follow");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test("composes the request jar from storage rows for accounts.google.com and strips host-scoped OSID rows — request composition only", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const { calls, fetch } = makeFetchSpy();
    await client({ fetch }).rotate("p");

    const cookieHeader = (calls[0].init.headers as Record<string, string>)["Cookie"];
    expect(cookieHeader).toBeDefined();
    const names = cookieHeader.split("; ").map((pair) => pair.split("=")[0]);

    // Host-scoped OSID rows poison the accounts.google.com call — stripped.
    expect(names).not.toContain("OSID");
    expect(names).not.toContain("__Secure-OSID");
    expect(cookieHeader).not.toContain("osid-value");
    expect(cookieHeader).not.toContain("secure-osid-value");
    // The accounts-routable identity + binding rows ride along.
    expect(names).toContain("SID");
    expect(names).toContain("LSID");
    expect(names).toContain("__Secure-1PSID");
    expect(names).toContain("__Secure-1PSIDTS");
    expect(cookieHeader).toContain("identity-sid");
    // .youtube.com rows do not route to accounts.google.com.
    expect(cookieHeader).not.toContain("psidts-youtube");
  });
});

describe("RotationClient response classification", () => {
  test("2xx + minted routable __Secure-1PSIDTS → rotated with the minted family parsed from Set-Cookie", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const { fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("p");

    expect(result.rotated).toBe(true);
    expect(result.withheld).toBeUndefined();
    expect(result.definitive).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.minted).toHaveLength(5);
    const names = result.minted!.map((c) => c.name).sort();
    expect(names).toEqual([
      "SIDCC",
      "__Secure-1PSIDCC",
      "__Secure-1PSIDTS",
      "__Secure-3PSIDCC",
      "__Secure-3PSIDTS",
    ]);
    const psidts = result.minted!.find((c) => c.name === "__Secure-1PSIDTS")!;
    expect(psidts.value).toBe("minted-psidts");
    expect(psidts.domain).toBe(".google.com");
    expect(psidts.path).toBe("/");
    expect(psidts.expires).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(psidts.secure).toBe(true);
    expect(psidts.httpOnly).toBe(true);
  });

  test("2xx without a minted routable PSIDTS → withheld: not an error, nothing persisted", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetchSpy(async () => responseWith(200, sidccOnlySetCookies()));
    const result = await client({ fetch }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.withheld).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.definitive).toBeUndefined();
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });

  test("401 → definitive (DBSC-challenged): typed shape, nothing persisted", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetchSpy(async () => responseWith(401, []));
    const result = await client({ fetch }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.definitive).toBe(true);
    expect(result.withheld).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });

  test("400 → withheld-equivalent non-error with a distinct wire-drift log", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const logger = makeLogger();
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetchSpy(async () => responseWith(400, []));
    const result = await client({ fetch, logger }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.definitive).toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
    const warnArg = String((logger.warn as ReturnType<typeof mock>).mock.calls[0]?.[0]);
    expect(warnArg).toContain("400");
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });

  test("network error is swallowed as a typed best-effort failure, never thrown", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const before = readFileSync(jarPath("p"), "utf-8");
    const fetchFn = async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    };
    const result = await client({ fetch: fetchFn as unknown as typeof fetch, logger: makeLogger() }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.error).toBeInstanceOf(RotationRequestError);
    expect((result.error as RotationRequestError).cause).toBeInstanceOf(TypeError);
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });
});

describe("RotationClient guards", () => {
  test("eligibility gate short-circuits before any network call", async () => {
    // No SID → rotateEligible fails regardless of the OSID anchor.
    writeJar("p", [row("__Secure-1PSID", "psid"), row("OSID", "osid-value", "gemini.google.com")]);
    ageJar("p");
    const { calls, fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.ineligible).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("mtime rate-limit: a jar written < 60s ago skips without a POST", async () => {
    writeJar("p", fullJar());
    const { calls, fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("p");

    expect(result.rotated).toBe(false);
    expect(result.rateLimited).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("an aged jar mtime (≥ 60s) fires the POST", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const { calls, fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("p");
    expect(result.rotated).toBe(true);
    expect(calls.length).toBe(1);
  });

  test("a future jar mtime (clock skew) counts as fresh and skips", async () => {
    writeJar("p", fullJar());
    ageJar("p", -30);
    const { calls, fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("p");
    expect(result.rateLimited).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("concurrent callers share the in-flight claim: one POST, no stampede", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    let release!: () => void;
    const gate = new Promise<Response>((resolve) => {
      release = () => resolve(responseWith(200, mintedSetCookies()));
    });
    const calls: CapturedCall[] = [];
    const fetchFn = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init: init ?? {} });
      return await gate;
    };
    const c = client({ fetch: fetchFn as unknown as typeof fetch });
    const first = c.rotate("p");
    const second = await c.rotate("p");

    expect(second.rotated).toBe(false);
    expect(second.inFlight).toBe(true);
    // Let the first caller's async guards (mtime stat, jar load) settle so it
    // actually reaches the fetch before we assert on it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.length).toBe(1);

    release();
    const firstResult = await first;
    expect(firstResult.rotated).toBe(true);
  });

  test("a profile with no stored jar fails best-effort without a POST", async () => {
    const { calls, fetch } = makeFetchSpy();
    const result = await client({ fetch }).rotate("ghost");
    expect(result.rotated).toBe(false);
    expect(result.error).toBeInstanceOf(RotationRequestError);
    expect(calls.length).toBe(0);
  });
});

describe("RotationClient persistence (CookieStore CAS)", () => {
  class SpyStore extends CookieStore {
    saveCalls = 0;
    override async save(profile: string, cookies: Cookie[], snapshot: Map<string, string>): Promise<void> {
      this.saveCalls += 1;
      await super.save(profile, cookies, snapshot);
    }
  }

  test("merges minted rows via CAS; sibling cookies are preserved; only changed values land", async () => {
    writeJar("p", fullJar());
    ageJar("p");
    const store = new SpyStore();
    const { fetch } = makeFetchSpy(async () =>
      responseWith(200, [
        ...mintedSetCookies().slice(0, 2), // fresh 1PSIDTS + 3PSIDTS
        `SIDCC=existing-sidcc; Path=/; Domain=.google.com; Secure`, // unchanged value
        `__Secure-1PSIDCC=minted-1psidcc; Path=/; Domain=.google.com; Secure`,
        `__Secure-3PSIDCC=minted-3psidcc; Path=/; Domain=.google.com; Secure`,
      ]),
    );
    const result = await client({ fetch, cookieStore: store }).rotate("p");

    expect(result.rotated).toBe(true);
    expect(store.saveCalls).toBe(1);
    const disk = readJar("p");
    expect(disk.find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("minted-psidts");
    expect(disk.find((c) => c.name === "__Secure-3PSIDTS")?.value).toBe("minted-psidts-3");
    // Sibling rows untouched: unchanged mint is not clobbered, SID keeps its value.
    expect(disk.find((c) => c.name === "SIDCC")?.value).toBe("existing-sidcc");
    expect(disk.find((c) => c.name === "SID")?.value).toBe("identity-sid");
    // The stored jar still holds the host-scoped OSID rows (strip is request-only).
    expect(disk.find((c) => c.name === "OSID")?.value).toBe("osid-value");
    expect(disk.find((c) => c.name === "__Secure-OSID")?.value).toBe("secure-osid-value");
  });

  test("a mint that changes no value performs no CAS write at all", async () => {
    writeJar("p", [
      row("__Secure-1PSIDTS", "minted-psidts"),
      row("__Secure-3PSIDTS", "minted-psidts-3"),
      row("SIDCC", "minted-sidcc"),
      row("__Secure-1PSIDCC", "minted-1psidcc"),
      row("__Secure-3PSIDCC", "minted-3psidcc"),
      row("SID", "identity-sid"),
      row("OSID", "osid-value", "gemini.google.com"),
    ]);
    ageJar("p");
    const store = new SpyStore();
    const before = readFileSync(jarPath("p"), "utf-8");
    const { fetch } = makeFetchSpy();
    const result = await client({ fetch, cookieStore: store }).rotate("p");

    expect(result.rotated).toBe(true);
    expect(store.saveCalls).toBe(0);
    expect(readFileSync(jarPath("p"), "utf-8")).toBe(before);
  });
});
