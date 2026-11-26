import {
  DEFAULT_HISTORY_MESSAGES,
  MAX_HISTORY_DAYS,
  MAX_HISTORY_MESSAGES,
  formatMessageLine,
  type GetChatHistoryArgs,
} from "../ai/index.js";
import { childLogger } from "../logger/index.js";
import type { ChatMessage, JsonObject } from "../types/index.js";
import { toError } from "../utils/index.js";
import type { ZaloGateway } from "../zalo/index.js";

const log = childLogger("handlers.history");

/** Upper bound on the transcript sent back to the model (newest lines are kept). */
const MAX_TRANSCRIPT_CHARS = 40_000;
/** Each message is cut to this length so one wall of text cannot fill the transcript. */
const MAX_LINE_CHARS = 600;
/** Calls allowed per incoming message: one is enough to summarise, more would just burn tokens. */
const MAX_CALLS = 2;
const DAY_MS = 86_400_000;
/** Vietnam has no DST, so times without an offset are read as UTC+07:00. */
const VN_OFFSET_MS = 7 * 3_600_000;

export interface HistoryToolContext {
  readonly gateway: ZaloGateway;
  /** The message being answered; only messages before it are returned. */
  readonly message: ChatMessage;
  /** Known id → display name; senders found in the fetched history are added to it. */
  readonly names: Map<string, string>;
  readonly timeZone: string;
  /** Called once per successful call (for stats). */
  readonly onUse: () => void;
}

export interface HistoryTool {
  getChatHistory(args: GetChatHistoryArgs): Promise<JsonObject>;
}

/** A resolved request: a time range, or the last N messages. */
type HistoryRequest =
  | { readonly kind: "range"; readonly from: number; readonly to: number }
  | { readonly kind: "count"; readonly count: number };

/**
 * get_chat_history for one message: loads older messages of the thread (Zalo cloud history for
 * groups, the Redis buffer for direct chats) for a time range of at most MAX_HISTORY_DAYS calendar
 * days, or the last N messages, and returns them as transcript lines for the model to summarise.
 * A range that is too long, reversed or in the future is refused with a reason the model must relay.
 */
export function createHistoryTool(ctx: HistoryToolContext): HistoryTool {
  let calls = 0;

  return {
    async getChatHistory(args: GetChatHistoryArgs): Promise<JsonObject> {
      calls += 1;
      if (calls > MAX_CALLS) {
        return { error: "Đã lấy lịch sử rồi, hãy trả lời dựa trên kết quả trước." };
      }

      const { thread, msgId, timestamp: now } = ctx.message;
      const request = resolveRequest(args, now, ctx.timeZone);
      if ("reason" in request) {
        log.info({ thread, args, reason: request.reason }, "get_chat_history refused");
        return {
          rejected: true,
          reason: request.reason,
          instruction:
            "KHÔNG tóm tắt. Từ chối ngắn gọn, nêu đúng lý do trên và gợi ý chia thành các khoảng tối đa " +
            `${MAX_HISTORY_DAYS} ngày (vd 1–8/11, 9–16/11…).`,
        };
      }

      let messages: readonly ChatMessage[];
      let missingBefore: number | null = null;
      try {
        if (request.kind === "range") {
          const range = await ctx.gateway.getMessagesInRange(thread, request.from, request.to, msgId);
          messages = range.messages;
          // History does not reach back to `from`: tell the model where the available part starts.
          if (!range.complete && range.oldestAvailable !== null) missingBefore = range.oldestAvailable;
        } else {
          messages = (await ctx.gateway.getRecentMessages(thread, request.count, msgId)).filter((m) => m.timestamp <= now);
        }
      } catch (error: unknown) {
        log.warn({ err: toError(error), thread }, "get_chat_history failed");
        return { error: "Không tải được lịch sử chat lúc này. Báo người dùng thử lại sau." };
      }

      // A range may hold more than MAX_HISTORY_MESSAGES: keep the newest ones.
      const capped = messages.slice(-MAX_HISTORY_MESSAGES);
      for (const m of capped) if (!ctx.names.has(m.senderId)) ctx.names.set(m.senderId, m.senderName);
      const lines = capped.map((m) => {
        const line = formatMessageLine(m, (id) => ctx.names.get(id) ?? id, ctx.timeZone);
        const own = m.senderId === ctx.gateway.self.id ? " (tin của bot)" : "";
        return truncate(line, MAX_LINE_CHARS) + own;
      });
      const transcript = keepNewest(lines, MAX_TRANSCRIPT_CHARS);
      ctx.onUse();

      const notes: string[] = [];
      if (request.kind === "range" && missingBefore !== null) {
        notes.push(
          missingBefore > request.to
            ? `Không có tin nào trong khoảng này: tin cũ nhất bot tải được là lúc ${formatTime(missingBefore, ctx.timeZone)} (bot chỉ thấy tin từ khi đăng nhập Zalo, và chỉ quét được khoảng 1000 tin gần nhất).`
            : `Bot chỉ có tin từ ${formatTime(missingBefore, ctx.timeZone)}; phần trước đó trong khoảng được hỏi không có (bot chưa đăng nhập Zalo lúc đó).`,
        );
      }
      if (transcript.length < messages.length) {
        notes.push(`Khoảng này có ${messages.length} tin, chỉ lấy ${transcript.length} tin mới nhất.`);
      }
      if (transcript.length === 0 && notes.length === 0) notes.push("Không có tin nhắn nào trong khoảng này.");

      const first = capped.at(-transcript.length);
      const last = capped.at(-1);
      log.info(
        { thread, request, total: messages.length, returned: transcript.length, missingBefore },
        "Chat history loaded",
      );
      return {
        messages: transcript.length,
        ...(request.kind === "range"
          ? { requested: `${formatTime(request.from, ctx.timeZone)} → ${formatTime(request.to, ctx.timeZone)}` }
          : {}),
        ...(first && last && transcript.length > 0
          ? { from: formatTime(first.timestamp, ctx.timeZone), to: formatTime(last.timestamp, ctx.timeZone) }
          : {}),
        ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
        transcript: transcript.join("\n"),
      };
    },
  };
}

/** Turns the tool arguments into a request, or a refusal reason. `now` is the asking message's time. */
export function resolveRequest(args: GetChatHistoryArgs, now: number, timeZone: string): HistoryRequest | { reason: string } {
  if (args.from !== undefined || args.to !== undefined) {
    const from = args.from !== undefined ? parseTime(args.from, "start") : null;
    const to = args.to !== undefined ? parseTime(args.to, "end") : now;
    if (from === null || to === null) {
      return { reason: `Không hiểu mốc thời gian "${args.from ?? ""}${args.to ? ` → ${args.to}` : ""}".` };
    }
    return checkRange(from, Math.min(to, now), now, timeZone);
  }
  if (args.minutes !== undefined) return checkRange(now - Math.round(args.minutes) * 60_000, now, now, timeZone);
  return { kind: "count", count: args.count ?? DEFAULT_HISTORY_MESSAGES };
}

function checkRange(from: number, to: number, now: number, timeZone: string): HistoryRequest | { reason: string } {
  if (from > now) return { reason: `Thời điểm bắt đầu ${formatTime(from, timeZone)} ở tương lai.` };
  if (from > to) {
    return { reason: `Mốc bắt đầu (${formatTime(from, timeZone)}) nằm sau mốc kết thúc (${formatTime(to, timeZone)}).` };
  }
  const days = calendarDays(from, to);
  if (days > MAX_HISTORY_DAYS) {
    return {
      reason:
        `Khoảng ${formatDate(from)} → ${formatDate(to)} dài ${days} ngày, vượt giới hạn tối đa ${MAX_HISTORY_DAYS} ngày ` +
        "(quá nhiều tin để tóm tắt trong một lần).",
    };
  }
  return { kind: "range", from, to };
}

/** Number of calendar days between two instants in Vietnam time (1/11 any hour → 8/11 = 7). */
function calendarDays(from: number, to: number): number {
  return Math.floor((to + VN_OFFSET_MS) / DAY_MS) - Math.floor((from + VN_OFFSET_MS) / DAY_MS);
}

/**
 * Parses 'YYYY-MM-DD', 'YYYY-MM-DD HH:mm[:ss]' or the ISO 'T' form, with an optional 'Z' / ±HH:mm
 * offset (none = Vietnam time). A date alone means 00:00 for a start and 23:59:59.999 for an end.
 */
export function parseTime(input: string, edge: "start" | "end"): number | null {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(input.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, sec, zone] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const dateOnly = h === undefined;
  const hours = dateOnly ? (edge === "end" ? 23 : 0) : Number(h);
  const minutes = dateOnly ? (edge === "end" ? 59 : 0) : Number(mi);
  const seconds = dateOnly ? (edge === "end" ? 59 : 0) : Number(sec ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;

  let offsetMs = VN_OFFSET_MS;
  if (zone && zone.toUpperCase() !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    offsetMs = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
  } else if (zone) {
    offsetMs = 0;
  }
  const utc = Date.UTC(year, month - 1, day, hours, minutes, seconds, dateOnly && edge === "end" ? 999 : 0);
  // Reject dates that rolled over (e.g. 31/11 → 1/12).
  if (new Date(utc).getUTCDate() !== day) return null;
  return utc - offsetMs;
}

/** Keeps the newest lines whose total length fits in `maxChars`. */
function keepNewest(lines: readonly string[], maxChars: number): string[] {
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) continue;
    if (total + line.length + 1 > maxChars) break;
    kept.push(line);
    total += line.length + 1;
  }
  return kept.reverse();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "26/11/2026" in Vietnam time. */
function formatDate(epochMs: number): string {
  const d = new Date(epochMs + VN_OFFSET_MS);
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()}`;
}

function formatTime(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
  }).format(new Date(epochMs));
}
