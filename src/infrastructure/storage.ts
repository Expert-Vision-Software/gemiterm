import { ensureDir, existsFile, getFileMtime, readJsonFile, writeTextFile, removeDir, renameDir } from "./io.ts";
import type { Cookie, ProfileStatus } from "../core/types.ts";
import {
  getProfilePath,
  getProfileDir,
  getDefaultProfileMarkerPath,
} from "./path-utils.ts";
import {
  getDefaultProfileName,
  setDefaultProfileName,
  listProfiles,
} from "./config.ts";
import { missingRequiredCookies, secondaryBindingIsLive } from "../auth/cookie-policy.ts";
import { PSID_COOKIE_NAME, PSIDTS_COOKIE_NAME, SID_COOKIE_NAME } from "../auth/auth-constants.ts";

interface StorageState {
  cookies: Cookie[];
}

// Binding-aware status gate (spec #38, ticket #41), routed through the shared
// policy module so status cannot drift from the validator: active = the
// tier-1 set (__Secure-1PSID + SID + host-only OSID @ gemini.google.com) is
// present AND (__Secure-1PSIDTS present OR the secondary binding is live).
// missingRequiredCookies encodes exactly that conjunction when storage rows
// are passed (row/domain-aware OSID, liveness-aware PSIDTS waiver).
function validateCookies(cookies: Cookie[]): boolean {
  const names = new Set(cookies.map((c) => c.name));
  return missingRequiredCookies(names, cookies).size === 0;
}

function getCookieExpiryTimestamp(cookies: Cookie[]): number | null {
  let maxExpiry: number | null = null;
  for (const cookie of cookies) {
    if (
      (cookie.name === "__Secure-1PSID" || cookie.name === "__Secure-1PSIDTS") &&
      cookie.expires > 0
    ) {
      const ms = cookie.expires * 1000;
      if (maxExpiry === null || ms > maxExpiry) {
        maxExpiry = ms;
      }
    }
  }
  return maxExpiry;
}

// The isActive expiry gate is policy-aware (review rulings 2026-12-05,
// spec #38 finding (a)①): it weighs only rows whose freshness the policy
// actually requires (cookie-policy.ts — the same authority validateCookies
// consults, so the two gates cannot contradict each other):
//   - the tier-1 identity rows `__Secure-1PSID` and `SID` ALWAYS,
//   - `__Secure-1PSIDTS` rows ONLY while `secondaryBindingIsLive(rows)` is
//     false — a waived PSIDTS's expiry is irrelevant.
// The gate returns the EARLIEST expiry among those rows: every
// freshness-required row must be unexpired, so one expired required row
// vetoes even when a fresher sibling would mask it in a max. Session-scoped
// rows (expires <= 0 / absent) never weigh in, and a jar with no
// expiry-bearing required row at all returns null — the existing
// null-means-active semantics. `getCookieExpiryTimestamp` (the status
// DISPLAY date) stays untouched — this gate decides active/inactive only.
function policyRequiredExpiryMs(cookies: Cookie[]): number | null {
  const psidtsRequired = !secondaryBindingIsLive(cookies);
  let earliestRequired: number | null = null;
  for (const cookie of cookies) {
    const freshnessRequired =
      cookie.name === PSID_COOKIE_NAME ||
      cookie.name === SID_COOKIE_NAME ||
      (cookie.name === PSIDTS_COOKIE_NAME && psidtsRequired);
    if (!freshnessRequired || !(cookie.expires > 0)) {
      continue;
    }
    const ms = cookie.expires * 1000;
    if (earliestRequired === null || ms < earliestRequired) {
      earliestRequired = ms;
    }
  }
  return earliestRequired;
}

export class CookieStorage {
  async save(profileName: string, cookies: Cookie[]): Promise<void> {
    const filePath = getProfilePath(profileName);
    const state: StorageState = { cookies };
    await writeTextFile(filePath, JSON.stringify(state, null, 2));
  }

  async load(profileName: string): Promise<Cookie[]> {
    const filePath = getProfilePath(profileName);
    if (!(await existsFile(filePath))) {
      throw new Error(
        `No storage state found for profile '${profileName}'. Run 'gemiterm auth' to authenticate.`,
      );
    }
    const state = await readJsonFile<StorageState>(filePath);
    return state.cookies ?? [];
  }

  async delete(profileName: string): Promise<void> {
    const dir = getProfileDir(profileName);
    await removeDir(dir);
  }

  async list(): Promise<string[]> {
    return await listProfiles();
  }
}

export class ProfileManager {
  private readonly cookieStorage: CookieStorage;

  constructor(cookieStorage?: CookieStorage) {
    this.cookieStorage = cookieStorage ?? new CookieStorage();
  }

  async create(profileName: string): Promise<void> {
    const dir = getProfileDir(profileName);
    if (await existsFile(dir)) {
      throw new Error(`Profile '${profileName}' already exists.`);
    }
    const isFirst = (await listProfiles()).length === 0;
    await ensureDir(dir);
    if (isFirst) {
      await setDefaultProfileName(profileName);
    }
  }

  async delete(name: string): Promise<void> {
    await this.cookieStorage.delete(name);
    if ((await getDefaultProfileName()) === name) {
      const remaining = await listProfiles();
      if (remaining.length > 0) {
        await setDefaultProfileName(remaining[0]);
      } else {
        const marker = getDefaultProfileMarkerPath();
        if (await existsFile(marker)) {
          await removeDir(marker);
        }
      }
    }
  }

  async rename(oldName: string, newName: string): Promise<void> {
    const oldDir = getProfileDir(oldName);
    const newDir = getProfileDir(newName);
    if (!(await existsFile(oldDir))) {
      throw new Error(`Profile '${oldName}' does not exist.`);
    }
    if (await existsFile(newDir)) {
      throw new Error(`Profile '${newName}' already exists.`);
    }
    await renameDir(oldDir, newDir);
    if ((await getDefaultProfileName()) === oldName) {
      await setDefaultProfileName(newName);
    }
  }

  async setDefault(name: string): Promise<void> {
    if (!(await existsFile(getProfileDir(name)))) {
      throw new Error(`Profile '${name}' does not exist.`);
    }
    await setDefaultProfileName(name);
  }

  async getDefault(): Promise<string> {
    return await getDefaultProfileName();
  }

  async list(): Promise<string[]> {
    return await listProfiles();
  }

  async getStatus(name: string): Promise<ProfileStatus> {
    const defaultName = await getDefaultProfileName();
    const filePath = getProfilePath(name);
    const lastUsedAt = (await getFileMtime(filePath))?.toISOString() ?? null;
    if (!(await existsFile(filePath))) {
      return {
        name,
        exists: false,
        isActive: false,
        expiresAt: null,
        lastUsedAt,
        isDefault: name === defaultName,
      };
    }
    try {
      const cookies = await this.cookieStorage.load(name);
      const hasValidCookies = validateCookies(cookies);
      const expiresMs = policyRequiredExpiryMs(cookies);
      const isActive = hasValidCookies && (expiresMs === null || expiresMs > Date.now());
      let expiresAt: string | null = null;
      if (expiresMs !== null) {
        expiresAt = new Date(expiresMs).toISOString();
      }
      return {
        name,
        exists: true,
        isActive,
        expiresAt,
        lastUsedAt,
        isDefault: name === defaultName,
      };
    } catch {
      return {
        name,
        exists: true,
        isActive: false,
        expiresAt: null,
        lastUsedAt,
        isDefault: name === defaultName,
      };
    }
  }

  async getAllStatuses(): Promise<ProfileStatus[]> {
    const defaultName = await getDefaultProfileName();
    const profiles = await listProfiles();
    const statuses: ProfileStatus[] = [];
    for (const name of profiles) {
      const status = await this.getStatus(name);
      statuses.push({ ...status, isDefault: name === defaultName });
    }
    return statuses;
  }
}
