import type { AdminCommand } from "../commands/index.js";
import { childLogger } from "../logger/index.js";
import type { RedisClient } from "../redis/index.js";
import type { Notifier } from "../telegram/index.js";
import { sleep, toError } from "../utils/index.js";
import { ZaloNotConnectedError, type FriendRequest, type ZaloLogoutResult, type ZaloStatus } from "../zalo/index.js";
import type { BotStats } from "./stats.js";

const log = childLogger("admin");

const TIME_ZONE = "Asia/Ho_Chi_Minh";
const MAX_ERROR_LENGTH = 200;
/** Requests shown by /requests (a Telegram message is capped at 4096 characters). */
const MAX_LISTED_REQUESTS = 25;
const MAX_REQUEST_MESSAGE_LENGTH = 120;
/** Pause between accepts in "/accept all", so Zalo does not flag the account. */
const ACCEPT_ALL_DELAY_MS = 1_500;

/** The parts of the Zalo connection the admin commands need. */
export interface ZaloControl {
  status(): ZaloStatus;
  logout(): Promise<ZaloLogoutResult>;
  listFriendRequests(): Promise<FriendRequest[]>;
  acceptFriendRequest(userId: string): Promise<void>;
  rejectFriendRequest(userId: string): Promise<void>;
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
  "🛠️ Lệnh quản trị (gõ ở Telegram hoặc từ chính tài khoản Zalo của bot; kết quả luôn gửi về Telegram):",
  "",
  "/status — trạng thái bot (Zalo, Redis, AI, thống kê)",
  "/logout — đăng xuất Zalo, xoá session; bot sẽ gửi QR mới để đăng nhập lại",
  "",
  "Kết bạn Zalo (có lời mời mới bot sẽ tự báo ở đây):",
  "/requests (hoặc /ketban) — danh sách lời mời kết bạn đang chờ",
  "/accept <id> (hoặc /accept_<id>, /dongy <id>) — đồng ý kết bạn",
  "/accept all — đồng ý tất cả lời mời đang chờ",
  "/reject <id> (hoặc /reject_<id>, /tuchoi <id>) — từ chối",
  "",
  "/help — danh sách lệnh",
].join("\n");

/** Executes `/status`, `/logout`, `/help` and reports the result on Telegram. */
export class AdminController {
  private loggingOut = false;

  public constructor(private readonly deps: AdminControllerDeps) {}

  public async run(command: AdminCommand, source: AdminSource): Promise<void> {
    log.info({ command, source }, "Admin command");
    try {
      switch (command.name) {
        case "status":
          await this.deps.notifier.sendText(await this.buildStatus());
          return;
        case "logout":
          await this.logout();
          return;
        case "help":
          await this.deps.notifier.sendText(ADMIN_HELP);
          return;
        case "requests":
          await this.deps.notifier.sendText(formatRequestList(await this.deps.zalo.listFriendRequests()));
          return;
        case "accept":
          await this.answerRequest("accept", command.target);
          return;
        case "reject":
          await this.answerRequest("reject", command.target);
          return;
      }
    } catch (error: unknown) {
      const err = toError(error);
      log.error({ err, command, source }, "Admin command failed");
      const message =
        error instanceof ZaloNotConnectedError ? "bot chưa đăng nhập Zalo (xem /status)" : err.message;
      await this.deps.notifier.sendText(`❗ Lệnh /${command.name} lỗi: ${message}`);
    }
  }

  /** Forwards a new incoming Zalo friend request to Telegram. */
  public async notifyFriendRequest(request: FriendRequest): Promise<void> {
    const lines = ["👋 Lời mời kết bạn Zalo mới", `Tên: ${request.name} (id ${request.userId})`];
    if (request.message) lines.push(`Lời nhắn: "${truncate(request.message, MAX_REQUEST_MESSAGE_LENGTH)}"`);
    lines.push("", `Đồng ý: /accept_${request.userId}`, `Từ chối: /reject_${request.userId}`, "Xem tất cả: /requests");
    // Zalo can repeat the event (re-sent request, reconnect): one notice per person per 10 minutes.
    await this.deps.notifier.sendThrottled(`friend-request:${request.userId}`, lines.join("\n"), 10 * 60_000);
  }

  private async answerRequest(action: "accept" | "reject", target: string | null): Promise<void> {
    const verb = action === "accept" ? "đồng ý" : "từ chối";
    if (target === null) {
      await this.deps.notifier.sendText(
        `Thiếu id. Cú pháp: /${action} <id>${action === "accept" ? " hoặc /accept all" : ""}. Xem id bằng /requests.`,
      );
      return;
    }

    const pending = await this.deps.zalo.listFriendRequests();
    if (target === "all") {
      if (action !== "accept") {
        await this.deps.notifier.sendText("Không hỗ trợ /reject all, hãy từ chối từng người: /reject <id>.");
        return;
      }
      await this.acceptAll(pending);
      return;
    }
    if (!/^\d+$/.test(target)) {
      await this.deps.notifier.sendText(`"${target}" không phải id Zalo hợp lệ. Xem id bằng /requests.`);
      return;
    }

    const request = pending.find((r) => r.userId === target);
    if (!request) {
      await this.deps.notifier.sendText(
        `Không có lời mời kết bạn nào đang chờ từ id ${target} (có thể đã được xử lý hoặc bị huỷ). Xem /requests.`,
      );
      return;
    }
    if (action === "accept") await this.deps.zalo.acceptFriendRequest(request.userId);
    else await this.deps.zalo.rejectFriendRequest(request.userId);
    const left = pending.length - 1;
    await this.deps.notifier.sendText(
      `${action === "accept" ? "✅" : "🚫"} Đã ${verb} kết bạn với ${request.name} (id ${request.userId}).` +
        (left > 0 ? ` Còn ${left} lời mời đang chờ: /requests` : ""),
    );
  }

  private async acceptAll(pending: readonly FriendRequest[]): Promise<void> {
    if (pending.length === 0) {
      await this.deps.notifier.sendText("Không có lời mời kết bạn nào đang chờ.");
      return;
    }
    const accepted: string[] = [];
    const failed: string[] = [];
    for (const [index, request] of pending.entries()) {
      if (index > 0) await sleep(ACCEPT_ALL_DELAY_MS);
      try {
        await this.deps.zalo.acceptFriendRequest(request.userId);
        accepted.push(request.name);
      } catch (error: unknown) {
        log.warn({ err: toError(error), userId: request.userId }, "Accept failed");
        failed.push(`${request.name} (${toError(error).message})`);
      }
    }
    const lines = [`✅ Đã đồng ý ${accepted.length}/${pending.length} lời mời: ${accepted.join(", ") || "không ai"}.`];
    if (failed.length > 0) lines.push(`❗ Lỗi: ${failed.join("; ")}`);
    await this.deps.notifier.sendText(lines.join("\n"));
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

function formatRequestList(requests: readonly FriendRequest[]): string {
  if (requests.length === 0) return "📭 Không có lời mời kết bạn nào đang chờ.";
  const now = Date.now();
  const lines = [`📨 ${requests.length} lời mời kết bạn đang chờ:`, ""];
  for (const [index, request] of requests.slice(0, MAX_LISTED_REQUESTS).entries()) {
    const when = request.requestedAt ? ` · ${formatDuration(now - request.requestedAt)} trước` : "";
    lines.push(`${index + 1}. ${request.name} (id ${request.userId})${when}`);
    if (request.message) lines.push(`   "${truncate(request.message, MAX_REQUEST_MESSAGE_LENGTH)}"`);
    lines.push(`   /accept_${request.userId} · /reject_${request.userId}`);
  }
  if (requests.length > MAX_LISTED_REQUESTS) lines.push(`… và ${requests.length - MAX_LISTED_REQUESTS} lời mời khác.`);
  lines.push("", "Đồng ý tất cả: /accept all");
  return lines.join("\n");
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
