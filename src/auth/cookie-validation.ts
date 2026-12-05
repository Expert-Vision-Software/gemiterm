import type { Cookie } from "../core/types.ts";
import type { Logger } from "../infrastructure/logger.ts";
import { SessionValidationError } from "../core/errors.ts";
import {
  COMPANION_COOKIE_NAMES,
  GEMINI_APP_URL,
  OSID_COOKIE_NAME,
  OSID_REQUIRED_DOMAIN,
  PSIDTS_COOKIE_NAME,
  PSID_COOKIE_NAME,
  SID_COOKIE_NAME,
} from "./auth-constants.ts";
import { missingRequiredCookies, secondaryBindingIsLive } from "./cookie-policy.ts";

function domainMatches(host: string, cookieDomain: string): boolean {
  const attribute = cookieDomain.startsWith(".") ? cookieDomain.slice(1) : cookieDomain;
  if (attribute === "") {
    return false;
  }
  return host === attribute || host.endsWith(`.${attribute}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (cookiePath === "") {
    return true;
  }
  if (requestPath === cookiePath) {
    return true;
  }
  if (requestPath.startsWith(cookiePath)) {
    return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
  }
  return false;
}

function parseUrl(url: string): { host: string; path: string } {
  const parsed = new URL(url);
  return { host: parsed.hostname, path: parsed.pathname === "" ? "/" : parsed.pathname };
}

export function isRoutableTo(cookie: Cookie, url: string): boolean {
  const { host, path } = parseUrl(url);
  if (cookie.expires > 0 && cookie.expires * 1000 <= Date.now()) {
    return false;
  }
  return domainMatches(host, cookie.domain) && pathMatches(path, cookie.path);
}

/**
 * The rows that would actually be sent to `url` (RFC-6265-ish routing:
 * domain + path match, unexpired). This is the shared routing computation —
 * the session classifier's probe header and the SDK wire surface
 * (`toSdkCookieConfig`) must be the SAME row set, so both route through here
 * and cannot drift apart (spec #38, ticket #41).
 */
export function routableCookieRows<T extends Cookie>(cookies: T[], url: string = GEMINI_APP_URL): T[] {
  return cookies.filter(
    (c) =>
      typeof c.domain === "string" &&
      typeof c.path === "string" &&
      isRoutableTo(c, url),
  );
}

export function findRoutableCookieValue(
  cookies: Cookie[],
  name: string,
  url: string = GEMINI_APP_URL,
): string | null {
  const routable = cookies.find(
    (c) =>
      c.name === name &&
      typeof c.domain === "string" &&
      typeof c.path === "string" &&
      isRoutableTo(c, url),
  );
  if (routable) {
    return routable.value;
  }
  const any = cookies.find((c) => c.name === name);
  return any ? any.value : null;
}

export interface CookieValidatorDeps {
  logger: Logger;
}

export class CookieValidator {
  private companionWarned = false;
  private readonly logger: Logger;

  constructor(deps: CookieValidatorDeps) {
    this.logger = deps.logger;
  }

  // Tier-1 gate over the shared policy module (spec #38, ticket #41; OSID
  // strictness per decision #48 — hard raise with an actionable message). All
  // requirement decisions come from missingRequiredCookies/secondaryBindingIsLive
  // so validator, capture gate, status, and recovery cannot drift apart.
  validate(cookies: Cookie[]): void {
    const names = new Set(cookies.map((c) => c.name));
    const missing = missingRequiredCookies(names, cookies);

    if (missing.has(PSID_COOKIE_NAME)) {
      throw new SessionValidationError(
        `Missing required cookie ${PSID_COOKIE_NAME}. Run 'gemiterm auth' to authenticate.`,
      );
    }

    if (missing.has(SID_COOKIE_NAME)) {
      throw new SessionValidationError(
        `Missing required cookie ${SID_COOKIE_NAME}. Run 'gemiterm auth' to authenticate.`,
      );
    }

    if (missing.has(OSID_COOKIE_NAME)) {
      throw new SessionValidationError(
        `Missing required cookie ${OSID_COOKIE_NAME} scoped to domain ${OSID_REQUIRED_DOMAIN} ` +
          `(required since Google's 2026-11-20 change; __Secure-OSID does not substitute). ` +
          `Run 'gemiterm auth' to authenticate.`,
      );
    }

    if (missing.has(PSIDTS_COOKIE_NAME)) {
      throw new SessionValidationError(
        `Missing required cookie ${PSIDTS_COOKIE_NAME} ` +
          "(the secondary binding is incomplete or expired, so it cannot be waived). " +
          "Run 'gemiterm auth' to authenticate.",
      );
    }

    // Routability is a PSIDTS requirement only while PSIDTS is required: a
    // live secondary binding waives both the PSIDTS presence check above and
    // any routability expectation on its rows (spec #38 ablation row 2).
    if (!secondaryBindingIsLive(cookies)) {
      const routable = cookies.some((c) => c.name === PSIDTS_COOKIE_NAME && isRoutableTo(c, GEMINI_APP_URL));
      if (!routable) {
        const scopesSet = new Set<string>();
        for (const c of cookies) {
          if (c.name === PSIDTS_COOKIE_NAME) {
            scopesSet.add(c.domain);
          }
        }
        const scopes = [...scopesSet].join(", ") || "(none)";
        throw new SessionValidationError(
          `Cookie ${PSIDTS_COOKIE_NAME} is expired or not routable to ${GEMINI_APP_URL} — present scopes: [${scopes}]. Run 'gemiterm auth' to authenticate.`,
        );
      }
    }

    this.warnOnMissingCompanions(cookies);
  }

  private warnOnMissingCompanions(cookies: Cookie[]): void {
    if (this.companionWarned) {
      return;
    }
    const present = new Set(cookies.map((c) => c.name));
    const hasAnyCompanion = COMPANION_COOKIE_NAMES.some((name) => present.has(name));
    if (!hasAnyCompanion) {
      this.companionWarned = true;
      this.logger.warn(
        `Session jar has none of the companion cookies (${COMPANION_COOKIE_NAMES.join(", ")}). ` +
          "Un-ablated surfaces may misbehave; run 'gemiterm auth' to capture a full jar.",
      );
    }
  }
}
