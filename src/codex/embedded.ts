import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { createApp, isAuthLocallyAvailable, resolveAuthPath } from "codex-as-api";
import { z } from "zod";
import { childLogger } from "../logger/index.js";
import type { RedisClient } from "../redis/index.js";
import type { Notifier } from "../telegram/index.js";
import { sleep, toError } from "../utils/index.js";

const log = childLogger("codex");

/** Redis key holding a base64 copy of codex-as-api's auth.json (survives container restarts). */
const AUTH_BACKUP_KEY = "codex:auth";
/** How often auth.json is re-synced to Redis (token refreshes rewrite it) and the login is re-checked. */
const WATCH_INTERVAL_MS = 5 * 60_000;
const LOGIN_POLL_MS = 5_000;
/** Device codes sent before pausing, so an unattended bot does not spam Telegram. */
const LOGIN_MAX_ATTEMPTS = 3;
const LOGIN_PAUSE_MS = 15 * 60_000;

export interface EmbeddedCodexOptions {
  readonly port: number;
  readonly redis: RedisClient;
  readonly notifier: Notifier;
}

const authStatusSchema = z.object({ status: z.string() });
const loginStartSchema = z.object({
  id: z.string(),
  status: z.string(),
  expires_at: z.string().optional(),
  verification_url: z.string().optional(),
  user_code: z.string().optional(),
});
const loginRecordSchema = z.object({ id: z.string(), status: z.string(), error_code: z.string().optional() });
const modelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
/** Minimal shape of a usable auth.json; anything else is never backed up or restored. */
const authFileSchema = z.looseObject({
  tokens: z.looseObject({ access_token: z.string().min(1), refresh_token: z.string().min(1) }),
});

function isValidAuthFile(content: Buffer): boolean {
  try {
    return authFileSchema.safeParse(JSON.parse(content.toString("utf-8"))).success;
  } catch {
    return false;
  }
}

function localAuthUsable(authPath: string): boolean {
  try {
    return isAuthLocallyAvailable(authPath);
  } catch {
    return false;
  }
}

/**
 * Runs codex-as-api inside this process (127.0.0.1 only) and keeps it logged in:
 *   restore auth.json from Redis → if not authenticated, device-code login with the code sent to Telegram
 *   → back up auth.json to Redis after login and whenever a token refresh rewrites it.
 */
export class EmbeddedCodex {
  private server: Server | null = null;
  private origin = "";
  private readonly adminKey: string;
  private readonly authPath: string;
  private lastBackupHash: string | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private loggingIn: Promise<void> | null = null;

  public constructor(private readonly options: EmbeddedCodexOptions) {
    // The management API (/auth/*) only works with an admin key; it never leaves this process.
    this.adminKey = process.env.CODEX_AS_API_ADMIN_KEY?.trim() || randomBytes(24).toString("hex");
    process.env.CODEX_AS_API_ADMIN_KEY = this.adminKey;
    this.authPath = resolveAuthPath();
  }

  /** OpenAI-compatible base URL (with `/v1`) for `CodexClient`. */
  public get baseUrl(): string {
    return `${this.origin}/v1`;
  }

  public async start(): Promise<void> {
    await this.restoreAuth();
    const app = createApp({ authPath: this.authPath });
    this.server = await new Promise<Server>((resolve, reject) => {
      const server = app.listen(this.options.port, "127.0.0.1", () => resolve(server));
      server.once("error", reject);
    });
    const { port } = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${port}`;
    log.info({ url: this.baseUrl, authPath: this.authPath }, "Embedded codex-as-api started");
  }

  /** Blocks until codex-as-api has valid credentials, running the Telegram device login if needed. */
  public async ensureLoggedIn(): Promise<void> {
    if ((await this.authStatus()) !== "authenticated") await this.restoreAuth();
    if ((await this.authStatus()) === "authenticated") {
      await this.backupAuth();
      log.info("Codex already authenticated");
      return;
    }
    this.loggingIn ??= this.loginLoop().finally(() => {
      this.loggingIn = null;
    });
    await this.loggingIn;
  }

  /** Periodically backs up refreshed tokens and re-runs the login if credentials were revoked. */
  public startWatching(): void {
    this.watcher ??= setInterval(() => {
      void this.watchTick();
    }, WATCH_INTERVAL_MS);
    this.watcher.unref();
  }

  /** Logs a warning when a configured model is not in the account's catalog. */
  public async checkModels(models: readonly string[]): Promise<void> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, { signal: AbortSignal.timeout(15_000) });
      const parsed = modelsSchema.safeParse(await res.json());
      if (!res.ok || !parsed.success) {
        log.warn({ status: res.status }, "Could not list Codex models");
        return;
      }
      const available = parsed.data.data.map((m) => m.id);
      const missing = models.filter((m) => !available.includes(m));
      if (missing.length > 0) {
        log.warn({ missing, available }, "Configured Codex model(s) not available for this account");
        await this.options.notifier.sendText(
          `⚠️ Model Codex không có trong tài khoản: ${missing.join(", ")}. Có: ${available.join(", ")}`,
        );
      } else {
        log.info({ models, available: available.length }, "Codex models available");
      }
    } catch (error: unknown) {
      log.warn({ err: toError(error) }, "Could not list Codex models");
    }
  }

  public async stop(): Promise<void> {
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async watchTick(): Promise<void> {
    try {
      const status = await this.authStatus();
      if (status === "authenticated") {
        await this.backupAuth();
        return;
      }
      log.warn({ status }, "Codex credentials lost, starting login again");
      await this.ensureLoggedIn();
    } catch (error: unknown) {
      log.error({ err: toError(error) }, "Codex auth watch failed");
    }
  }

  private async loginLoop(): Promise<void> {
    for (;;) {
      for (let attempt = 1; attempt <= LOGIN_MAX_ATTEMPTS; attempt += 1) {
        try {
          if (await this.deviceLogin(attempt)) return;
        } catch (error: unknown) {
          const err = toError(error);
          log.error({ err, attempt }, "Codex device login failed");
          await this.options.notifier.sendText(`❗ Đăng nhập Codex lỗi: ${err.message}`);
          await sleep(30_000);
        }
      }
      log.warn({ pauseMs: LOGIN_PAUSE_MS }, "No Codex login after several codes, pausing");
      await this.options.notifier.sendText(
        `⏸ Chưa ai đăng nhập Codex sau ${LOGIN_MAX_ATTEMPTS} mã. Sẽ gửi mã mới sau ${Math.round(LOGIN_PAUSE_MS / 60_000)} phút.`,
      );
      await sleep(LOGIN_PAUSE_MS);
    }
  }

  /** One device-code attempt. Returns true on success, false if the code expired / was cancelled. */
  private async deviceLogin(attempt: number): Promise<boolean> {
    const res = await this.admin("POST", "/auth/login", { method: "device" });
    const body: unknown = await res.json();
    if (res.status === 409) {
      // A previous attempt is still pending inside codex-as-api; wait for it to settle.
      log.warn({ body }, "Codex login already in progress");
      await sleep(LOGIN_POLL_MS * 6);
      return (await this.authStatus()) === "authenticated" && (await this.afterLogin());
    }
    const start = loginStartSchema.safeParse(body);
    if (!res.ok || !start.success || !start.data.user_code || !start.data.verification_url) {
      throw new Error(`login start failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
    }
    const { id, user_code: code, verification_url: url, expires_at: expiresAt } = start.data;
    log.info({ attempt, url, expiresAt }, "Codex device login started, code sent to Telegram");
    await this.options.notifier.sendText(
      [
        `🔑 Đăng nhập Codex cho Zalo bot (lần ${attempt}/${LOGIN_MAX_ATTEMPTS})`,
        `1. Mở: ${url}`,
        `2. Đăng nhập tài khoản ChatGPT (Plus/Pro/Team)`,
        `3. Nhập mã: ${code}`,
        expiresAt ? `Mã hết hạn lúc ${new Date(expiresAt).toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}.` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );

    for (;;) {
      await sleep(LOGIN_POLL_MS);
      const poll = await this.admin("GET", `/auth/login/${encodeURIComponent(id)}`);
      const record = loginRecordSchema.safeParse(await poll.json());
      if (!poll.ok || !record.success) throw new Error(`login poll failed (HTTP ${poll.status})`);
      switch (record.data.status) {
        case "pending":
          continue;
        case "succeeded":
          return this.afterLogin();
        case "expired":
        case "cancelled":
          log.warn({ status: record.data.status }, "Codex device code not used");
          return false;
        default:
          throw new Error(`login ${record.data.status}${record.data.error_code ? ` (${record.data.error_code})` : ""}`);
      }
    }
  }

  private async afterLogin(): Promise<true> {
    await this.backupAuth();
    log.info("Codex login succeeded");
    await this.options.notifier.sendText("✅ Đã đăng nhập Codex, bot sẵn sàng trả lời.");
    return true;
  }

  private async authStatus(): Promise<string> {
    const res = await this.admin("GET", "/auth/status");
    const parsed = authStatusSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.status : "unknown";
  }

  private admin(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.adminKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** Writes the Redis copy of auth.json to disk when the local file is missing, empty or unusable. */
  private async restoreAuth(): Promise<void> {
    if (localAuthUsable(this.authPath)) return;
    const stored = await this.options.redis.get<string>(AUTH_BACKUP_KEY);
    if (typeof stored !== "string" || stored.length === 0) {
      log.info("No usable Codex credentials on disk or in Redis");
      return;
    }
    const content = Buffer.from(stored, "base64");
    if (!isValidAuthFile(content)) {
      log.warn("Codex credentials in Redis are invalid, ignoring");
      return;
    }
    await mkdir(dirname(this.authPath), { recursive: true, mode: 0o700 });
    await writeFile(this.authPath, content, { mode: 0o600 });
    await chmod(this.authPath, 0o600);
    this.lastBackupHash = createHash("sha256").update(content).digest("hex");
    log.info({ authPath: this.authPath }, "Restored Codex credentials from Redis");
  }

  private async backupAuth(): Promise<void> {
    let content: Buffer;
    try {
      content = await readFile(this.authPath);
    } catch {
      return;
    }
    // Never overwrite a good backup with an empty / partial file.
    if (!isValidAuthFile(content)) return;
    const hash = createHash("sha256").update(content).digest("hex");
    if (hash === this.lastBackupHash) return;
    await this.options.redis.set(AUTH_BACKUP_KEY, content.toString("base64"));
    this.lastBackupHash = hash;
    log.info("Codex credentials backed up to Redis");
  }
}
