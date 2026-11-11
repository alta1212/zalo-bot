import { z } from "zod";
import { ThreadType, type Message, type TMessage, type TGroupMessage } from "zca-js";
import type { ChatMessage, MessageMention, MessageQuote, ThreadKind } from "../types/index.js";

/** Rich (non-text) message content as sent by Zalo; every field is optional on the wire. */
const attachmentContentSchema = z.looseObject({
  title: z.string().nullish(),
  description: z.string().nullish(),
  href: z.string().nullish(),
  thumb: z.string().nullish(),
  params: z.string().nullish(),
});
type AttachmentContent = z.infer<typeof attachmentContentSchema>;

const photoParamsSchema = z.looseObject({ hd: z.string().nullish() });

const mentionSchema = z.object({
  uid: z.string(),
  pos: z.number(),
  len: z.number(),
  type: z.number().optional(),
});

const IMAGE_MSG_TYPES = new Set(["chat.photo", "chat.doodle"]);

const PLACEHOLDERS: Readonly<Record<string, string>> = {
  "chat.sticker": "[sticker]",
  "chat.gif": "[ảnh GIF]",
  "chat.video.msg": "[video]",
  "chat.voice": "[tin nhắn thoại]",
  "share.file": "[tệp]",
  "chat.location.new": "[vị trí]",
  "chat.recommended": "[liên kết]",
  "chat.link": "[liên kết]",
  "chat.ecard": "[thiệp]",
  "chat.poll": "[bình chọn]",
  "chat.todo": "[công việc]",
};

function threadKindOf(type: ThreadType): ThreadKind {
  return type === ThreadType.Group ? "group" : "user";
}

function parseAttachment(content: TMessage["content"]): AttachmentContent | null {
  if (typeof content === "string") return null;
  const parsed = attachmentContentSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
}

function extractImageUrl(attachment: AttachmentContent): string | null {
  if (attachment.params) {
    try {
      const params = photoParamsSchema.safeParse(JSON.parse(attachment.params));
      if (params.success && params.data.hd) return params.data.hd;
    } catch {
      // params is not JSON — fall through to href/thumb.
    }
  }
  return attachment.href || attachment.thumb || null;
}

interface ExtractedContent {
  readonly text: string;
  readonly imageUrls: string[];
}

function extractContent(data: TMessage): ExtractedContent {
  if (typeof data.content === "string") return { text: data.content, imageUrls: [] };

  const attachment = parseAttachment(data.content);
  if (IMAGE_MSG_TYPES.has(data.msgType)) {
    const url = attachment ? extractImageUrl(attachment) : null;
    const caption = attachment?.title?.trim() ?? "";
    return { text: caption.length > 0 ? caption : "[ảnh]", imageUrls: url ? [url] : [] };
  }

  const placeholder = PLACEHOLDERS[data.msgType] ?? `[${data.msgType}]`;
  const detail = [attachment?.title, attachment?.href].find((v): v is string => typeof v === "string" && v.length > 0);
  return { text: detail ? `${placeholder} ${detail}` : placeholder, imageUrls: [] };
}

function extractMentions(data: TMessage | TGroupMessage): MessageMention[] {
  if (!("mentions" in data) || !Array.isArray(data.mentions)) return [];
  const parsed = z.array(mentionSchema).safeParse(data.mentions);
  if (!parsed.success) return [];
  return parsed.data.map((m) => ({ uid: m.uid, pos: m.pos, len: m.len, isAll: m.type === 1 || m.uid === "-1" }));
}

function extractQuote(data: TMessage): MessageQuote | null {
  if (!data.quote) return null;
  return { ownerId: String(data.quote.ownerId), text: data.quote.msg || "[đính kèm]" };
}

/**
 * Converts a zca-js message into the app's `ChatMessage`.
 * zca-js reports `uidFrom = "0"` for the logged-in account, so `ownId`/`ownName` are substituted.
 */
export function normalizeMessage(message: Message, own: { readonly id: string; readonly name: string }): ChatMessage {
  const data: TMessage | TGroupMessage = message.data;
  const { text, imageUrls } = extractContent(data);
  const timestamp = Number.parseInt(data.ts, 10);
  return {
    msgId: String(data.msgId),
    cliMsgId: String(data.cliMsgId),
    thread: { kind: threadKindOf(message.type), id: message.threadId },
    senderId: message.isSelf ? own.id : String(data.uidFrom),
    senderName: message.isSelf ? own.name : data.dName || String(data.uidFrom),
    text,
    imageUrls,
    mentions: extractMentions(data),
    quote: extractQuote(data),
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    isSelf: message.isSelf,
  };
}
