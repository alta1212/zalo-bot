import {
  DEFAULT_HISTORY_MESSAGES,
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

/**
 * get_chat_history for one message: loads up to MAX_HISTORY_MESSAGES older messages of the thread
 * (Zalo cloud history for groups, the Redis buffer for direct chats) and returns them as transcript
 * lines, so the model can summarise "what happened in the last 2 hours".
 */
export function createHistoryTool(ctx: HistoryToolContext): HistoryTool {
  let calls = 0;

  return {
    async getChatHistory(args: GetChatHistoryArgs): Promise<JsonObject> {
      calls += 1;
      if (calls > MAX_CALLS) {
        return { error: "Đã lấy lịch sử rồi, hãy trả lời dựa trên kết quả trước." };
      }

      const { thread, msgId, timestamp } = ctx.message;
      const limit = args.minutes !== undefined ? args.count ?? MAX_HISTORY_MESSAGES : args.count ?? DEFAULT_HISTORY_MESSAGES;
      const since = args.minutes !== undefined ? timestamp - args.minutes * 60_000 : null;

      let fetched: ChatMessage[];
      try {
        // With a time window, load the maximum and filter by time; the cap still applies.
        fetched = await ctx.gateway.getRecentMessages(thread, args.minutes !== undefined ? MAX_HISTORY_MESSAGES : limit, msgId);
      } catch (error: unknown) {
        log.warn({ err: toError(error), thread }, "get_chat_history failed");
        return { error: "Không tải được lịch sử chat lúc này. Báo người dùng thử lại sau." };
      }

      const messages = fetched
        .filter((m) => m.timestamp <= timestamp && (since === null || m.timestamp >= since))
        .slice(-limit);
      for (const m of messages) if (!ctx.names.has(m.senderId)) ctx.names.set(m.senderId, m.senderName);

      const lines = messages.map((m) => {
        const line = formatMessageLine(m, (id) => ctx.names.get(id) ?? id, ctx.timeZone);
        const own = m.senderId === ctx.gateway.self.id ? " (tin của bot)" : "";
        return truncate(line, MAX_LINE_CHARS) + own;
      });
      const transcript = keepNewest(lines, MAX_TRANSCRIPT_CHARS);
      ctx.onUse();
      log.info(
        { thread, minutes: args.minutes, count: args.count, fetched: fetched.length, returned: transcript.length },
        "Chat history loaded",
      );

      const first = messages.at(-transcript.length);
      const last = messages.at(-1);
      // The cap was hit while the oldest loaded message is still inside the window: older ones are missing.
      const windowCut = since !== null && fetched.length >= MAX_HISTORY_MESSAGES && (fetched[0]?.timestamp ?? 0) >= since;
      return {
        messages: transcript.length,
        ...(first && last
          ? { from: formatTime(first.timestamp, ctx.timeZone), to: formatTime(last.timestamp, ctx.timeZone) }
          : {}),
        ...(transcript.length === 0
          ? { note: "Không có tin nhắn nào trong khoảng này (bot chỉ thấy tin từ lúc đăng nhập)." }
          : windowCut || transcript.length < messages.length
            ? { note: `Chỉ lấy được ${transcript.length} tin gần nhất trong khoảng được hỏi (giới hạn ${MAX_HISTORY_MESSAGES} tin).` }
            : {}),
        transcript: transcript.join("\n"),
      };
    },
  };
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

function formatTime(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
  }).format(new Date(epochMs));
}
