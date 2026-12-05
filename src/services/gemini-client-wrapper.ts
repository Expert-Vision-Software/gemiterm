import type { GeminiCookies, GeminiOptions } from "gemini-web-sdk";
import type { ChatInfo, Cookie, Message } from "../core/types.ts";
import type { Logger } from "../infrastructure/logger.ts";
import type { ChatMetadata } from "./chat-metadata-storage.ts";
import { ChatMetadataStorage } from "./chat-metadata-storage.ts";
import { GeminiAPIError, AuthenticationError } from "../core/errors.ts";

export interface GeminiClientDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Gemini: new (options?: GeminiOptions) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AuthError: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  APIError: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  UsageLimitExceeded: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ModelInvalid: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TemporarilyBlocked: new (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  GeminiError: new (...args: any[]) => any;
}

let _realDeps: GeminiClientDeps | undefined;
function getRealDeps(): GeminiClientDeps {
  if (!_realDeps) {
    _realDeps = require("gemini-web-sdk") as GeminiClientDeps;
  }
  return _realDeps!;
}

interface AxiosLikeError {
  code?: string;
  message?: string;
}

interface RawChatRow {
  cid: string;
  title: string;
  pinned: boolean;
  timestamp: number;
}

interface RawChatTurn {
  role: string;
  text: string;
  rid?: string;
  rcid?: string;
}

interface RawAvailableModel {
  model_id: string;
  model_name?: string;
  display_name?: string;
}

interface RawChatSession {
  cid: string;
  metadata?: (string | null)[];
  generateContent(opts: { prompt: string }): Promise<{ text: { toString(): string }; cid?: string; metadata?: (string | null)[] }>;
}

export interface GeminiClientConfig {
  secure1psid: string;
  secure1psidts?: string | null;
  /**
   * Every jar row routable to the Gemini app URL (spec #38, ticket #41) — the
   * same row set the session classifier's probe header sends. Since Google's
   * 2026-11-20 change the app host requires the full cookie set (host-only
   * `OSID` included); PSID(+PSIDTS) alone 302s to ServiceLogin. The SDK
   * flattens these into one Cookie header per request.
   */
  routableCookies?: Cookie[];
}

export type ProfileCookieLoader = (profileName: string) => Promise<GeminiClientConfig>;

function extractChatMetadata(metadata: (string | null)[] | undefined): ChatMetadata | null {
  if (!metadata) return null;
  const rid = metadata[1];
  const rcid = metadata[2];
  if (!rid && !rcid) return null;
  const ctx = metadata[9];
  return { rid: rid ?? "", rcid: rcid ?? "", ctx: ctx === "" ? null : (ctx ?? null) };
}

export class GeminiClientService {
  private client: InstanceType<GeminiClientDeps["Gemini"]> | null = null;
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  readonly logger: Logger;
  readonly profileCookieLoader?: ProfileCookieLoader;
  readonly profileName?: string;
  private readonly deps: GeminiClientDeps;
  private readonly chatMetadata: ChatMetadataStorage;

  constructor(config: GeminiClientConfig, logger: Logger, profileCookieLoader?: ProfileCookieLoader, profileName?: string, _deps?: GeminiClientDeps, chatMetadata?: ChatMetadataStorage);
  constructor(config: GeminiClientConfig, logger: Logger, profileCookieLoader?: ProfileCookieLoader, profileName?: string, _deps?: "_test", chatMetadata?: ChatMetadataStorage);
  constructor(config: GeminiClientConfig, logger: Logger, profileCookieLoader?: ProfileCookieLoader, profileName?: string, _deps?: GeminiClientDeps | "_test", chatMetadata?: ChatMetadataStorage) {
    this.logger = logger;
    this.profileCookieLoader = profileCookieLoader;
    this.profileName = profileName;
    this.deps = (typeof _deps === "object" ? _deps : null) ?? getRealDeps();
    // Full gemini-routable wire surface (spec #38, ticket #41): the SDK sends
    // one Cookie header per request built from this map, so every row routable
    // to the app host must be present — not just PSID(+PSIDTS). The typed
    // `cookies` constructor option (gemini-web-sdk 3.0.0) takes the whole map
    // at construction; `secure_1psid` stays as the SDK's documented fallback.
    const cookies: GeminiCookies = {};
    for (const row of config.routableCookies ?? []) {
      cookies[row.name] = row.value;
    }
    if (config.secure1psidts) {
      cookies["__Secure-1PSIDTS"] = config.secure1psidts;
    }
    this.client = new this.deps.Gemini({
      secure_1psid: config.secure1psid,
      cookies,
      timeout: 300_000,
      autoClose: false,
    });
    this.chatMetadata = chatMetadata ?? new ChatMetadataStorage(logger);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.client!.init();
    await this.initPromise;
    this.initialized = true;
  }

  private toDomainChatInfo(raw: RawChatRow, profileName?: string): ChatInfo {
    return {
      id: raw.cid,
      title: raw.title,
      isPinned: raw.pinned,
      timestamp: raw.timestamp * 1000,
      ...(profileName ? { profile: profileName } : {}),
    };
  }

  private toDomainMessages(turns: RawChatTurn[], conversationId: string): Message[] {
    return turns.map((turn) => ({
      role: turn.role === "model" ? "model" : "user",
      content: turn.text,
      conversationId,
    }));
  }

  private toDomainModelName(model: RawAvailableModel): string {
    return model.model_name || model.display_name || model.model_id;
  }

  private translateError(e: unknown): GeminiAPIError | AuthenticationError {
    if (e instanceof this.deps.AuthError) {
      return new AuthenticationError(
        "Session expired or invalid. Please run 'gemiterm login' again.",
      );
    }
    const ax = e as AxiosLikeError;
    if (ax.code === "ECONNABORTED") {
      return new GeminiAPIError("Request to Gemini timed out");
    }
    if (
      ax.code === "HPE_HEADER_OVERFLOW" ||
      ax.code === "UND_ERR_HEADERS_OVERFLOW" ||
      /parse error: header overflow/i.test(ax.message ?? "")
    ) {
      // axios wraps the llhttp HPE_HEADER_OVERFLOW error verbatim; the code may
      // live on the top-level error or only the message survives, so match both
      // (see issue #24 spike: verified on Bun 1.4.1 and Node 22).
      const err = new GeminiAPIError(
        "Gemini's response headers exceeded the local HTTP parser limit (16 KB). " +
        "This is usually a proxy or large-cookie artifact, not a session problem. " +
        'Workaround: bun --max-http-header-size=65536 "$(which gemiterm)" <command>; ' +
        "unset http_proxy/https_proxy to test the proxy path.",
      );
      err.cause = e;
      return err;
    }
    if (e instanceof this.deps.UsageLimitExceeded) {
      return new GeminiAPIError("Gemini usage limit reached; try again later or switch model");
    }
    if (e instanceof this.deps.TemporarilyBlocked) {
      return new GeminiAPIError("Temporarily blocked by Gemini; try a proxy or wait");
    }
    if (e instanceof this.deps.ModelInvalid) {
      return new GeminiAPIError("Model is invalid or unavailable");
    }
    if (e instanceof this.deps.APIError || e instanceof this.deps.GeminiError) {
      const msg = e.message;
      if (/\b(timed out|timeout|stalled)\b/i.test(msg)) {
        return new GeminiAPIError("Request to Gemini timed out");
      }
      const err = new GeminiAPIError(e.message);
      err.cause = e;
      return err;
    }
    return new GeminiAPIError("Unexpected error: " + String(e));
  }

  async forProfile(profileName: string): Promise<GeminiClientService> {
    if (!this.profileCookieLoader) {
      throw new Error("profile cookie loader is required for forProfile");
    }
    const config = await this.profileCookieLoader(profileName);
    return new GeminiClientService(
      config,
      this.logger,
      this.profileCookieLoader,
      profileName,
      this.deps,
      this.chatMetadata,
    );
  }

  async profileHasConversation(profileName: string, conversationId: string): Promise<boolean> {
    try {
      const profileClient = await this.forProfile(profileName);
      const chats = await profileClient.listChats();
      return chats.some((chat) => chat.id === conversationId);
    } catch {
      return false;
    }
  }

  async listChats(options?: {
    limit?: number;
    offset?: number;
    search?: string;
  }): Promise<ChatInfo[]> {
    try {
      await this.init();
      const raw = await this.client!.chats() as RawChatRow[];
      let chats: ChatInfo[] = (raw ?? []).map((c) => this.toDomainChatInfo(c, this.profileName));

      if (options?.search) {
        const query = options.search.toLowerCase();
        chats = chats.filter((c) => c.title.toLowerCase().includes(query));
      }

      chats.sort((a, b) => b.timestamp - a.timestamp);

      if (options?.offset) {
        chats = chats.slice(options.offset);
      }
      if (options?.limit) {
        chats = chats.slice(0, options.limit);
      }
      return chats;
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`listChats failed: ${e}`);
      throw err;
    }
  }

  async fetchChat(conversationId: string): Promise<Message[]> {
    try {
      await this.init();
      const raw = (await this.client!.readChat(conversationId)) as RawChatTurn[] | null;
      const turns = raw ?? [];
      if (turns.length > 0) {
        const lastModelTurn = [...turns].reverse().find((t) => t.role === "model");
        if (lastModelTurn?.rid && this.profileName) {
          await this.chatMetadata.save(this.profileName, conversationId, {
            rid: lastModelTurn.rid,
            rcid: lastModelTurn.rcid ?? "",
            ctx: null,
          });
        }
      }
      const messages = turns.length === 0 ? [] : this.toDomainMessages(turns, conversationId);
      return messages;
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`fetchChat failed: ${e}`);
      throw err;
    }
  }

  async deleteChat(conversationId: string): Promise<void> {
    try {
      await this.init();
      await this.client!.deleteChat(conversationId);
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`deleteChat failed: ${e}`);
      throw err;
    }
  }

  private buildSession(conversationId: string, metadata?: (string | null)[], model?: string): RawChatSession {
    const session = model !== undefined && model !== "" ? this.client!.newChat({ model }) : this.client!.newChat();
    if (metadata) {
      session.metadata = metadata;
    } else if (conversationId) {
      session.cid = conversationId;
    }
    return session;
  }

  async sendMessage(conversationId: string, message: string, model?: string): Promise<string> {
    try {
      await this.init();
      let session: RawChatSession;
      if (this.profileName) {
        const stored = await this.chatMetadata.lookup(this.profileName, conversationId);
        if (stored) {
          session = this.buildSession(conversationId, [
            conversationId, stored.rid, stored.rcid, null, null, null, null, null, null,
            stored.ctx ?? "",
          ], model);
        } else {
          this.logger.debug(
            `sendMessage: no prior metadata for cid='${conversationId}' on profile='${this.profileName}'; falling back to cid-only send.`,
          );
          session = this.buildSession(conversationId, undefined, model);
        }
      } else {
        session = this.buildSession(conversationId, undefined, model);
      }
      const output = await session.generateContent({ prompt: message });
      const captured = extractChatMetadata(output.metadata);
      if (captured && this.profileName) {
        await this.chatMetadata.save(this.profileName, conversationId, captured);
      }
      const text = output.text.toString();
      return text;
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`sendMessage failed: ${e}`);
      throw err;
    }
  }

  async startNewChat(message: string, model?: string): Promise<{ response: string; conversationId: string }> {
    try {
      await this.init();
      const session = this.buildSession("", undefined, model);
      const output = await session.generateContent({ prompt: message });
      const response = output.text.toString();
      const conversationId = output.cid ?? session.cid;
      if (this.profileName) {
        const captured = extractChatMetadata(output.metadata);
        if (captured) {
          await this.chatMetadata.save(this.profileName, conversationId, captured);
        }
      }
      return { response, conversationId };
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`startNewChat failed: ${e}`);
      throw err;
    }
  }

  async listModels(): Promise<string[]> {
    try {
      await this.init();
      const raw = await this.client!.models();
      const models = (raw ?? []).map((m: RawAvailableModel) => this.toDomainModelName(m));
      return models;
    } catch (e) {
      const err = this.translateError(e);
      this.logger.debug(`listModels failed: ${e}`);
      throw err;
    }
  }

  getDefaultModel(): string {
    const env = process.env.GEMITERM_MODEL;
    if (env !== undefined && env.trim().length > 0) {
      return env.trim();
    }
    return "gemini-3-flash";
  }

  isAuthenticated(): boolean {
    return this.initialized;
  }
}
