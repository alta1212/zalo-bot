import type { Content, Part } from "@google/genai";
import type { ChatMessage, Person, ThreadRef } from "../types/index.js";

/** An image already downloaded and ready to inline. */
export interface PromptImage {
  readonly mimeType: string;
  readonly base64: string;
}

export interface PromptMessage {
  readonly message: ChatMessage;
  readonly images: readonly PromptImage[];
}

export interface PromptContext {
  readonly thread: ThreadRef;
  readonly bot: Person;
  readonly sender: Person;
  /** Known group members (empty for direct chats). */
  readonly members: readonly Person[];
  readonly now: Date;
  readonly timeZone: string;
}

/** Syntax the model must use to tag someone; converted to a real Zalo mention by the handler. */
export const MENTION_TOKEN_EXAMPLE = "<@USER_ID>";
export const MENTION_TOKEN_REGEX = /<@([0-9A-Za-z_.-]+)>/g;

const MAX_MEMBERS_IN_PROMPT = 150;

export function buildSystemInstruction(ctx: PromptContext): string {
  const isGroup = ctx.thread.kind === "group";
  const nowText = formatTimestamp(ctx.now.getTime(), ctx.timeZone, true);
  const lines: string[] = [
    `Bạn là "${ctx.bot.name}" (Zalo id ${ctx.bot.id}), một trợ lý thân thiện trong ${
      isGroup ? "một nhóm chat Zalo" : "cuộc trò chuyện riêng trên Zalo"
    }. Thời gian hiện tại: ${nowText} (${ctx.timeZone}).`,
    "Trả lời bằng tiếng Việt (trừ khi người dùng dùng ngôn ngữ khác), ngắn gọn, tự nhiên như tin nhắn chat, không dùng markdown (không **, #, bảng).",
    "Ngữ cảnh gồm các tin nhắn gần nhất, mỗi dòng có dạng: [thời gian] Tên (id ...) [tag: ...]: nội dung. Tin nhắn cuối cùng là tin cần trả lời.",
    "Bạn có thể xem ảnh được gửi kèm trong ngữ cảnh.",
    "",
    "QUY TẮC GHI NHỚ (function calling):",
    "- Khi người dùng yêu cầu ghi nhớ / lưu lại thông tin → gọi save_memory. Viết content thành câu đầy đủ dùng tên người cụ thể.",
    "- Khi người dùng hỏi về thông tin đã nhờ nhớ, hoặc hỏi thông tin về một người → gọi search_memory trước khi trả lời.",
    "- Nếu search_memory không trả về kết quả → trả lời rằng không tìm thấy thông tin, KHÔNG được bịa.",
    "- Chỉ dựa vào dữ liệu trả về từ công cụ cho các thông tin đã ghi nhớ.",
  ];

  if (isGroup) {
    lines.push(
      `- subjectUserIds / userIds: dùng id của người gửi (${ctx.sender.id}) và/hoặc những người được tag trong tin nhắn.`,
      "",
      "GẮN THẺ (TAG):",
      `- Để tag ai đó, viết đúng cú pháp ${MENTION_TOKEN_EXAMPLE} (vd: <@${ctx.sender.id}>). Hệ thống sẽ tự đổi thành @Tên.`,
      "- Khi câu trả lời nhắc tới người có trong dữ liệu ghi nhớ, hãy tag đúng người đó bằng id.",
      "- Không tự viết @Tên thủ công, không tag id không có trong danh sách thành viên.",
    );
    const members = ctx.members.slice(0, MAX_MEMBERS_IN_PROMPT);
    if (members.length > 0) {
      lines.push("", `THÀNH VIÊN NHÓM (${ctx.members.length}):`, ...members.map((m) => `- ${m.name} (id ${m.id})`));
    }
  } else {
    lines.push(
      `- Đây là chat riêng: chỉ lưu và tra cứu thông tin về chính người đang chat (${ctx.sender.name}, id ${ctx.sender.id}).`,
      "- Không dùng cú pháp tag trong chat riêng.",
    );
  }
  return lines.join("\n");
}

/**
 * Converts history + the current message into Gemini `contents`.
 * Messages from the bot become `model` turns; everything else becomes `user` turns.
 * Consecutive turns with the same role are merged.
 */
export function buildContents(
  history: readonly PromptMessage[],
  current: PromptMessage,
  resolveName: (userId: string) => string,
  timeZone: string,
): Content[] {
  const contents: Content[] = [];
  const all = [...history, current];

  for (const [index, entry] of all.entries()) {
    const isCurrent = index === all.length - 1;
    const role = entry.message.isSelf ? "model" : "user";
    const parts: Part[] = [];

    if (role === "model") {
      parts.push({ text: entry.message.text });
    } else {
      const prefix = isCurrent ? ">>> TIN NHẮN CẦN TRẢ LỜI:\n" : "";
      parts.push({ text: prefix + formatMessageLine(entry.message, resolveName, timeZone) });
      for (const image of entry.images) {
        parts.push({ inlineData: { mimeType: image.mimeType, data: image.base64 } });
      }
    }

    const last = contents[contents.length - 1];
    if (last && last.role === role && last.parts) {
      last.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  // Gemini expects the conversation to start with a user turn.
  if (contents[0]?.role === "model") contents.shift();
  return contents;
}

export function formatMessageLine(
  message: ChatMessage,
  resolveName: (userId: string) => string,
  timeZone: string,
): string {
  const time = formatTimestamp(message.timestamp, timeZone, false);
  const tags = message.mentions
    .filter((mention) => !mention.isAll)
    .map((mention) => `${resolveName(mention.uid)} (id ${mention.uid})`);
  const tagText = message.mentions.some((m) => m.isAll) ? " [tag: @Tất cả]" : tags.length > 0 ? ` [tag: ${tags.join(", ")}]` : "";
  const quoteText = message.quote
    ? ` [trả lời ${resolveName(message.quote.ownerId)}: "${truncate(message.quote.text, 120)}"]`
    : "";
  const imageText = message.imageUrls.length > 0 ? ` [kèm ${message.imageUrls.length} ảnh]` : "";
  return `[${time}] ${message.senderName} (id ${message.senderId})${tagText}${quoteText}${imageText}: ${message.text}`;
}

function formatTimestamp(epochMs: number, timeZone: string, withYear: boolean): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    ...(withYear ? { year: "numeric", weekday: "long" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(epochMs));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
