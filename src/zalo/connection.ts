import { CloseReason, ThreadType, type API, type Message } from "zca-js";
import type { Notifier } from "../telegram/index.js";
import type { ChatMessage, Person, ThreadRef } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { sleep, toError } from "../utils/index.js";
import { loginToZalo, QrLoginPausedError, type LoginResult } from "./auth.js";
import { ZcaGateway, type ZaloGateway } from "./gateway.js";
import type { HistoryStore } from "./historyStore.js";
import type { GroupMemberService } from "./members.js";
import type { StickerService } from "./stickers.js";
import type { SessionStore } from "./session.js";

const log = childLogger("zalo.connection");

const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export type IncomingMessageHandler = (message: ChatMessage, gateway: ZaloGateway) => Promise<void>;

export interface ZaloConnectionDeps {
  readonly sessionStore: SessionStore;
  readonly history: HistoryStore;
  readonly members: GroupMemberService;
  readonly stickers: StickerService;
  readonly notifier: Notifier;
  readonly qrMaxAttempts: number;
  readonly qrPauseMs: number;
  readonly logRawMessages: boolean;
  readonly onMessage: IncomingMessageHandler;
}

interface CloseInfo {
  readonly code: number;
  readonly reason: string;
}

/** `logging-in`: waiting for session restore / QR scan; `reconnecting`: zca-js is retrying the socket. */
export type ZaloConnectionState = "logging-in" | "connected" | "reconnecting" | "stopped";

/** Snapshot of the Zalo connection, for `/status`. */
export interface ZaloStatus {
  readonly state: ZaloConnectionState;
  /** Logged-in account, `null` before the first login of this process or after a logout. */
  readonly self: Person | null;
  readonly loginMethod: LoginResult["method"] | null;
  /** Epoch ms when the current socket connected, `null` when not connected. */
  readonly connectedSince: number | null;
  /** Successful logins since the process started. */
  readonly logins: number;
  readonly lastClose: (CloseInfo & { readonly at: number }) | null;
}

export interface ZaloLogoutResult {
  /** True if a live Zalo session was closed (false: the bot was not logged in). */
  readonly wasConnected: boolean;
  /** Error message when Zalo's own logout endpoint failed (the local session is cleared anyway). */
  readonly remoteError: string | null;
}

/**
 * Supervises the Zalo session: login → listen → on close, notify Telegram and log in again.
 * Runs until `stop()` is called.
 */
export class ZaloConnection {
  private stopped = false;
  private currentApi: API | null = null;
  private state: ZaloConnectionState = "logging-in";
  private self: Person | null = null;
  private loginMethod: LoginResult["method"] | null = null;
  private connectedSince: number | null = null;
  private logins = 0;
  private lastClose: (CloseInfo & { readonly at: number }) | null = null;
  /** Set by `logout()` so the supervisor does not report the resulting close as a failure. */
  private logoutRequested = false;

  public constructor(private readonly deps: ZaloConnectionDeps) {}

  public async run(): Promise<void> {
    let backoff = MIN_BACKOFF_MS;
    while (!this.stopped) {
      this.state = "logging-in";
      try {
        const { api, self, method } = await loginToZalo({
          sessionStore: this.deps.sessionStore,
          notifier: this.deps.notifier,
          qrMaxAttempts: this.deps.qrMaxAttempts,
        });
        log.info({ selfId: self.id, selfName: self.name, method }, "Zalo login complete");
        backoff = MIN_BACKOFF_MS;
        this.self = self;
        this.loginMethod = method;
        this.logins += 1;

        const gateway = new ZcaGateway(api, self, this.deps.history, this.deps.members, this.deps.stickers);
        this.currentApi = api;
        const closed = await this.listen(api, gateway);
        this.currentApi = null;
        this.connectedSince = null;
        this.lastClose = { ...closed, at: Date.now() };
        if (this.stopped) break;

        if (this.logoutRequested) {
          // Session already cleared by logout(): the next login sends a fresh QR to Telegram.
          this.logoutRequested = false;
          this.self = null;
          this.loginMethod = null;
          log.info(closed, "Zalo listener closed after logout, waiting for a new QR login");
          await sleep(MIN_BACKOFF_MS);
          continue;
        }

        log.warn(closed, "Zalo listener closed, re-running login flow");
        await this.deps.notifier.sendText(
          `⚠️ Zalo listener bị ngắt (code ${closed.code}${closed.reason ? `: ${closed.reason}` : ""}). Đang đăng nhập lại…`,
        );
        if (closed.code === CloseReason.DuplicateConnection) {
          // Another web session took over; wait a bit longer to avoid kicking each other in a loop.
          await sleep(60_000);
        } else {
          await sleep(MIN_BACKOFF_MS);
        }
      } catch (error: unknown) {
        if (this.stopped) break;
        if (error instanceof QrLoginPausedError) {
          const minutes = Math.round(this.deps.qrPauseMs / 60_000);
          log.warn({ pauseMs: this.deps.qrPauseMs }, error.message);
          await this.deps.notifier.sendText(
            `⏸️ Không ai quét QR sau ${this.deps.qrMaxAttempts} lần. Sẽ thử lại sau ${minutes} phút.`,
          );
          await sleep(this.deps.qrPauseMs);
          continue;
        }
        const err = toError(error);
        log.error({ err, retryInMs: backoff }, "Zalo login/listen failed");
        await this.deps.notifier.sendThrottled(
          "zalo-login-error",
          `❗ Lỗi đăng nhập Zalo: ${err.message}. Thử lại sau ${Math.round(backoff / 1000)}s.`,
          10 * 60_000,
        );
        await sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  public stop(): void {
    this.stopped = true;
    this.state = "stopped";
    this.currentApi?.listener.stop();
  }

  public status(): ZaloStatus {
    return {
      state: this.state,
      self: this.self,
      loginMethod: this.loginMethod,
      connectedSince: this.connectedSince,
      logins: this.logins,
      lastClose: this.lastClose,
    };
  }

  /**
   * Logs the Zalo account out: clears the saved session in Redis, asks Zalo to invalidate the
   * cookies (best-effort) and closes the listener. The supervisor then starts a fresh QR login.
   */
  public async logout(): Promise<ZaloLogoutResult> {
    await this.deps.sessionStore.clear();
    const api = this.currentApi;
    if (!api) {
      log.info("Logout requested while not connected; session cleared");
      return { wasConnected: false, remoteError: null };
    }

    this.logoutRequested = true;
    let remoteError: string | null = null;
    try {
      await api.logout();
    } catch (error: unknown) {
      const err = toError(error);
      remoteError = err.message;
      log.warn({ err }, "Zalo logout endpoint failed; closing the listener anyway");
    }
    // zca-js may already have closed the socket; stop() is a no-op then.
    api.listener.stop();
    log.warn("Zalo account logged out");
    return { wasConnected: true, remoteError };
  }

  private listen(api: API, gateway: ZaloGateway): Promise<CloseInfo> {
    const listener = api.listener;

    return new Promise<CloseInfo>((resolve) => {
      listener.on("connected", () => {
        log.info("Zalo listener connected");
        this.state = "connected";
        this.connectedSince = Date.now();
        // Seed the 1-1 history buffer with recent direct messages.
        listener.requestOldMessages(ThreadType.User);
      });

      listener.on("disconnected", (code: CloseReason, reason: string) => {
        log.warn({ code, reason }, "Zalo listener disconnected (library will retry if possible)");
        this.state = "reconnecting";
        this.connectedSince = null;
      });

      listener.on("error", (error: unknown) => {
        log.error({ err: toError(error) }, "Zalo listener error");
      });

      listener.on("message", (message: Message) => {
        this.dispatch(message, gateway);
      });

      listener.on("old_messages", (messages: Message[]) => {
        void this.seedHistory(messages, gateway);
      });

      listener.on("closed", (code: CloseReason, reason: string) => {
        listener.removeAllListeners();
        resolve({ code, reason });
      });

      listener.start({ retryOnClose: true });
    });
  }

  private dispatch(raw: Message, gateway: ZaloGateway): void {
    if (this.deps.logRawMessages) {
      log.info({ type: raw.type, threadId: raw.threadId, isSelf: raw.isSelf, data: raw.data }, "Raw Zalo message");
    }
    let message: ChatMessage;
    try {
      message = gateway.ingest(raw);
    } catch (error: unknown) {
      log.error({ err: toError(error), threadId: raw.threadId }, "Failed to normalise incoming message");
      return;
    }
    this.deps.onMessage(message, gateway).catch((error: unknown) => {
      log.error({ err: toError(error), msgId: message.msgId }, "Unhandled error in message handler");
    });
  }

  private async seedHistory(raw: readonly Message[], gateway: ZaloGateway): Promise<void> {
    try {
      const byThread = new Map<string, { thread: ThreadRef; messages: ChatMessage[] }>();
      for (const item of raw) {
        const message = gateway.ingest(item);
        const key = `${message.thread.kind}:${message.thread.id}`;
        const bucket = byThread.get(key) ?? { thread: message.thread, messages: [] };
        bucket.messages.push(message);
        byThread.set(key, bucket);
      }
      await Promise.all(
        [...byThread.values()].map((bucket) => this.deps.history.appendMany(bucket.thread, bucket.messages)),
      );
      log.info({ messages: raw.length, threads: byThread.size }, "Seeded history buffer from old messages");
    } catch (error: unknown) {
      log.error({ err: toError(error) }, "Failed to seed history from old messages");
    }
  }
}
