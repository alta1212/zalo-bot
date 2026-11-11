import { z } from "zod";
import { ThreadType, type Message, type TMessage, type TGroupMessage, type TQuote } from "zca-js";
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

/** `quote.attach` JSON: the quoted attachment, with extra URL aliases added by Zalo clients. */
const quoteAttachSchema = z.looseObject({
  title: z.string().nullish(),
  description: z.string().nullish(),
  href: z.string().nullish(),
  thumb: z.string().nullish(),
  thumbUrl: z.string().nullish(),
  oriUrl: z.string().nullish(),
  normalUrl: z.string().nullish(),
  hdUrl: z.string().nullish(),
  params: z.string().nullish(),
});
type QuoteAttach = z.infer<typeof quoteAttachSchema>;

const photoParamsSchema = z.looseObject({ hd: z.string().nullish() });

const mentionSchema = z.object({
  uid: z.string(),
  pos: z.number(),
  len: z.number(),
  type: z.number().optional(),
});

const IMAGE_MSG_TYPES = new Set(["chat.photo", "chat.doodle"]);
const LINK_MSG_TYPES = new Set(["chat.recommended", "chat.link"]);

/** Zalo client message types used in `quote.cliMsgType` (see zca-js getClientMessageType). */
const QUOTE_TYPE_PHOTO = new Set([32, 37]);
const QUOTE_TYPE_LINK = 38;
const QUOTE_TYPE_PLACEHOLDERS: Readonly<Record<number, string>> = {
  31: "[tin nhắn thoại]",
  36: "[sticker]",
  43: "[vị trí]",
  44: "[video]",
  46: "[tệp]",
  49: "[ảnh GIF]",
};

const PLACEHOLDERS: Readonly<Record<string, string>> = {
  "chat.sticker": "[sticker]",
  "chat.gif": "[ảnh GIF]",
  "chat.video.msg": "[video]",
  "chat.voice": "[tin nhắn thoại]",
  "share.file": "[tệp]",
  "chat.location.new": "[vị trí]",
  "chat.ecard": "[thiệp]",
  "chat.poll": "[bình chọn]",
  "chat.todo": "[công việc]",
};

const URL_REGEX = /https?:\/\/[^\s<>"'`]+/gi;

/** Extracts http(s) URLs from free text, trimming trailing punctuation. */
export function extractUrls(text: string): string[] {
  const found = text.match(URL_REGEX) ?? [];
  return found.map((url) => url.replace(/[),.!?;:]+$/, ""));
}

function uniqueUrls(urls: readonly (string | null | undefined)[]): string[] {
  const result: string[] = [];
  for (const url of urls) {
    if (url && /^https?:\/\//i.test(url) && !result.includes(url)) result.push(url);
  }
  return result;
}

function threadKindOf(type: ThreadType): ThreadKind {
  return type === ThreadType.Group ? "group" : "user";
}

function parseAttachment(content: TMessage["content"]): AttachmentContent | null {
  if (typeof content === "string") return null;
  const parsed = attachmentContentSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
}

function hdFromParams(params: string | null | undefined): string | null {
  if (!params) return null;
  try {
    const parsed = photoParamsSchema.safeParse(JSON.parse(params));
    return parsed.success && parsed.data.hd ? parsed.data.hd : null;
  } catch {
    return null;
  }
}

interface ExtractedContent {
  readonly text: string;
  readonly imageUrls: string[];
  readonly links: string[];
}

function extractContent(data: TMessage): ExtractedContent {
  if (typeof data.content === "string") {
    return { text: data.content, imageUrls: [], links: uniqueUrls(extractUrls(data.content)) };
  }

  const attachment = parseAttachment(data.content);

  if (IMAGE_MSG_TYPES.has(data.msgType)) {
    const url = attachment ? hdFromParams(attachment.params) ?? attachment.href ?? attachment.thumb ?? null : null;
    const caption = attachment?.title?.trim() ?? "";
    return {
      text: caption.length > 0 ? caption : "[ảnh]",
      imageUrls: url ? [url] : [],
      links: uniqueUrls(extractUrls(caption)),
    };
  }

  if (LINK_MSG_TYPES.has(data.msgType)) {
    // For link messages Zalo puts the typed text (usually containing the URL) in `title`.
    const typed = attachment?.title?.trim() ?? "";
    const links = uniqueUrls([attachment?.href, ...extractUrls(typed)]);
    return { text: typed.length > 0 ? typed : `[liên kết] ${links[0] ?? ""}`.trim(), imageUrls: [], links };
  }

  const placeholder = PLACEHOLDERS[data.msgType] ?? `[${data.msgType}]`;
  const title = attachment?.title?.trim();
  return {
    text: title ? `${placeholder} ${title}` : placeholder,
    imageUrls: [],
    links: [],
  };
}

function extractMentions(data: TMessage | TGroupMessage): MessageMention[] {
  if (!("mentions" in data) || !Array.isArray(data.mentions)) return [];
  const parsed = z.array(mentionSchema).safeParse(data.mentions);
  if (!parsed.success) return [];
  return parsed.data.map((m) => ({ uid: m.uid, pos: m.pos, len: m.len, isAll: m.type === 1 || m.uid === "-1" }));
}

function parseQuoteAttach(raw: string): QuoteAttach | null {
  if (!raw) return null;
  try {
    const parsed = quoteAttachSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Builds the quote from the payload alone (text + attachment URLs). */
export function extractQuote(quote: TQuote | undefined): MessageQuote | null {
  if (!quote) return null;
  const attach = parseQuoteAttach(typeof quote.attach === "string" ? quote.attach : "");
  const msgText = typeof quote.msg === "string" ? quote.msg.trim() : "";
  const type = Number(quote.cliMsgType);

  let text = msgText;
  let imageUrls: string[] = [];
  let links: string[] = uniqueUrls(extractUrls(msgText));

  if (QUOTE_TYPE_PHOTO.has(type)) {
    const url = attach
      ? hdFromParams(attach.params) ?? attach.hdUrl ?? attach.oriUrl ?? attach.normalUrl ?? attach.href ?? attach.thumbUrl ?? attach.thumb
      : null;
    imageUrls = url ? [url] : [];
    const caption = attach?.title?.trim() ?? "";
    text = msgText || caption || "[ảnh]";
  } else if (type === QUOTE_TYPE_LINK) {
    links = uniqueUrls([attach?.href, ...links, ...extractUrls(attach?.title ?? "")]);
    text = msgText || attach?.title?.trim() || `[liên kết] ${links[0] ?? ""}`.trim();
  } else if (!msgText) {
    text = QUOTE_TYPE_PLACEHOLDERS[type] ?? (attach?.title?.trim() || "[đính kèm]");
  }

  const globalId = Number(quote.globalMsgId);
  return {
    msgId: Number.isFinite(globalId) && globalId > 0 ? String(quote.globalMsgId) : null,
    ownerId: String(quote.ownerId),
    ownerName: typeof quote.fromD === "string" && quote.fromD.length > 0 ? quote.fromD : String(quote.ownerId),
    text,
    imageUrls,
    links,
  };
}

/**
 * Converts a zca-js message into the app's `ChatMessage`.
 * zca-js reports `uidFrom = "0"` for the logged-in account, so `ownId`/`ownName` are substituted.
 */
export function normalizeMessage(message: Message, own: { readonly id: string; readonly name: string }): ChatMessage {
  const data: TMessage | TGroupMessage = message.data;
  const { text, imageUrls, links } = extractContent(data);
  const timestamp = Number.parseInt(data.ts, 10);
  return {
    msgId: String(data.msgId),
    cliMsgId: String(data.cliMsgId),
    thread: { kind: threadKindOf(message.type), id: message.threadId },
    senderId: message.isSelf ? own.id : String(data.uidFrom),
    senderName: message.isSelf ? own.name : data.dName || String(data.uidFrom),
    text,
    imageUrls,
    links,
    mentions: extractMentions(data),
    quote: extractQuote(data.quote),
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    isSelf: message.isSelf,
  };
}
