import type { AdminCommand } from "../commands/index.js";
import { childLogger } from "../logger/index.js";
import type { RedisClient } from "../redis/index.js";
import type { Notifier } from "../telegram/index.js";
import { toError } from "../utils/index.js";
import type { ZaloLogoutResult, ZaloStatus } from "../zalo/index.js";
import type { BotStats } from "./stats.js";

const log = childLogger("admin");

const TIME_ZONE = "Asia/Ho_Chi_Minh";
const MAX_ERROR_LENGTH = 200;

/** The parts of the Zalo connection the admin commands need. */
export interface ZaloControl {
  status(): ZaloStatus;
  logout(): Promise<ZaloLogoutResult>;
}

export interface AdminControllerDeps {
  readonly zalo: ZaloControl;
  readonly redis: RedisClient;
  readonly notifier: Notifier;
  readonly stats: BotStats;
  readonly models: { readonly primary: string; readonly fallback: string | undefined };
  readonly dmFriendsOnly: boolean;
}

/** Where the command was typed; replies always go to the admin's Telegram chat. */
export type AdminSource = "zalo" | "telegram";

export const ADMIN_HELP = [
  "🛠️ Lệnh quản trị (gõ ở Telegram hoặc từ chính tài khoản Zalo của bot):",
  "/status — trạng thái bot (Zalo, Redis, AI, thống kê)",
  "/logout — đăng xuất Zalo, xoá session; bot sẽ gửi QR mới để đăng nhập lại",
  "/help — danh sách lệnh",
].join("\n");

/** Executes `/status`, `/logout`, `/help` and reports the result on Telegram. */
export class AdminController {
  private loggingOut = false;

  public constructor(private readonly deps: AdminControllerDeps) {}

  public async run(command: AdminCommand, source: AdminSource): Promise<void> {
    log.info({ command, source }, "Admin command");
    try {
      switch (command) {
        case "status":
          await this.deps.notifier.sendText(await this.buildStatus());
          return;
        case "logout":
          await this.logout();
          return;
        case "help":
          await this.deps.notifier.sendText(ADMIN_HELP);
          return;
      }
    } catch (error: unknown) {
      const err = toError(error);
      log.error({ err, command, source }, "Admin command failed");
      await this.deps.notifier.sendText(`❗ Lệnh /${command} lỗi: ${err.message}`);
    }
  }

  private async logout(): Promise<void> {
    if (this.loggingOut) {
      await this.deps.notifier.sendText("⏳ Đang đăng xuất rồi, đợi chút nhé.");
      return;
    }
    this.loggingOut = true;
    try {
      const account = this.deps.zalo.status().self;
      const result = await this.deps.zalo.logout();
      const who = account ? ` ${account.name} (${account.id})` : "";
      const lines = result.wasConnected
        ? [`👋 Đã đăng xuất Zalo${who} và xoá session.`]
        : ["👋 Bot chưa đăng nhập Zalo; đã xoá session đã lưu (nếu có)."];
      if (result.remoteError) lines.push(`⚠️ Zalo báo lỗi khi huỷ phiên (${result.remoteError}), nhưng session trên bot đã bị xoá.`);
      lines.push("Bot sẽ gửi QR mới qua Telegram để đăng nhập lại.");
      await this.deps.notifier.sendText(lines.join("\n"));
    } finally {
      this.loggingOut = false;
    }
  }

  private async buildStatus(): Promise<string> {
    const now = Date.now();
    const zalo = this.deps.zalo.status();
    const stats = this.deps.stats.snapshot();
    const redis = await this.pingRedis();
    const memory = process.memoryUsage();
    const { primary, fallback } = this.deps.models;

    const lines = ["📊 Trạng thái Zalo bot", "", `Zalo: ${describeZalo(zalo, now)}`];
    if (zalo.self) lines.push(`• Tài khoản: ${zalo.self.name} (${zalo.self.id})`);
    if (zalo.loginMethod) lines.push(`• Đăng nhập bằng: ${zalo.loginMethod === "qr" ? "quét QR" : "session đã lưu"}`);
    lines.push(`• Số lần đăng nhập từ lúc chạy: ${zalo.logins}`);
    if (zalo.lastClose) {
      const reason = zalo.lastClose.reason ? `: ${zalo.lastClose.reason}` : "";
      lines.push(`• Ngắt kết nối gần nhất: ${formatClock(zalo.lastClose.at)} (code ${zalo.lastClose.code}${reason})`);
    }

    lines.push(
      "",
      `Redis: ${redis}`,
      `AI: ${primary}${fallback ? ` → dự phòng ${fallback}` : ""}${stats.lastModel ? ` (lần gần nhất: ${stats.lastModel})` : ""}`,
      `Chat riêng: ${this.deps.dmFriendsOnly ? "chỉ bạn bè được dùng AI" : "ai cũng dùng được AI"}`,
      "",
      `Chạy được: ${formatDuration(now - stats.startedAt)} (từ ${formatClock(stats.startedAt)})`,
      `RAM: ${toMb(memory.rss)} MB (heap ${toMb(memory.heapUsed)} MB)`,
      "",
      "Thống kê từ lúc chạy:",
      `• Tin nhận: ${stats.messagesReceived}`,
      `• AI trả lời: ${stats.aiReplies} · lỗi: ${stats.aiFailures}`,
      `• Lần lấy lịch sử chat (tóm tắt): ${stats.summaries}`,
      `• Người lạ bị chặn (chat riêng): ${stats.strangersBlocked}`,
    );
    if (stats.lastError) {
      lines.push(`• Lỗi gần nhất (${formatClock(stats.lastError.at)}): ${truncate(stats.lastError.message, MAX_ERROR_LENGTH)}`);
    }
    return lines.join("\n");
  }

  private async pingRedis(): Promise<string> {
    const startedAt = Date.now();
    try {
      await this.deps.redis.ping();
      return `🟢 OK (${Date.now() - startedAt} ms)`;
    } catch (error: unknown) {
      return `🔴 lỗi: ${toError(error).message}`;
    }
  }
}

function describeZalo(status: ZaloStatus, now: number): string {
  switch (status.state) {
    case "connected":
      return status.connectedSince
        ? `🟢 đã kết nối ${formatDuration(now - status.connectedSince)} (từ ${formatClock(status.connectedSince)})`
        : "🟢 đã kết nối";
    case "reconnecting":
      return "🟡 mất kết nối, đang tự kết nối lại";
    case "logging-in":
      return "🟠 đang đăng nhập (khôi phục session hoặc chờ quét QR)";
    case "stopped":
      return "⚫ đã dừng";
  }
}

function formatClock(epochMs: number): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
  }).format(new Date(epochMs));
}

/** "2 ngày 3 giờ", "3 giờ 5 phút", "45 giây". */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  if (days > 0) return `${days} ngày ${hours} giờ`;
  if (hours > 0) return `${hours} giờ ${minutes} phút`;
  if (minutes > 0) return `${minutes} phút`;
  return `${totalSeconds} giây`;
}

function toMb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
