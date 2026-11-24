/** Kind of conversation a message belongs to. */
export type ThreadKind = "user" | "group";

/** Identifies a single conversation. Memories and history never cross thread boundaries. */
export interface ThreadRef {
  readonly kind: ThreadKind;
  readonly id: string;
}

/** A person referenced by id + display name. */
export interface Person {
  readonly id: string;
  readonly name: string;
}

/** A user tagged in a group message. `isAll` is true for an "@All" mention. */
export interface MessageMention {
  readonly uid: string;
  readonly pos: number;
  readonly len: number;
  readonly isAll: boolean;
}

/**
 * The message being replied to ("trả lời tin nhắn" in Zalo). Built from the quote payload;
 * the handler may replace it with the full original message when found in history.
 */
export interface MessageQuote {
  /** Global message id of the quoted message (matches `ChatMessage.msgId`), if known. */
  readonly msgId: string | null;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly text: string;
  readonly imageUrls: readonly string[];
  readonly links: readonly string[];
}

/** Normalised chat message used by every module (independent of zca-js wire format). */
export interface ChatMessage {
  readonly msgId: string;
  readonly cliMsgId: string;
  readonly thread: ThreadRef;
  readonly senderId: string;
  readonly senderName: string;
  /** Text content, or a short placeholder such as "[sticker]" for non-text messages. */
  readonly text: string;
  /** Image URLs attached to the message. */
  readonly imageUrls: readonly string[];
  /** Web links shared in the message (link previews + URLs found in text). */
  readonly links: readonly string[];
  readonly mentions: readonly MessageMention[];
  readonly quote: MessageQuote | null;
  /** Epoch milliseconds. */
  readonly timestamp: number;
  /** True when sent by the bot's own Zalo account. */
  readonly isSelf: boolean;
}

/** Group member as seen by the bot. */
export type GroupMember = Person;

/** A stored memory record (RAG data). */
export interface MemoryRecord {
  readonly id: string;
  readonly threadId: string;
  readonly threadType: ThreadKind;
  readonly content: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly subjects: readonly Person[];
  /** ISO-8601 timestamp. */
  readonly createdAt: string;
}

/** Outgoing image (e.g. a generated payment QR). */
export interface OutgoingImage {
  readonly data: Buffer;
  readonly mimeType: string;
  /** Must have an extension (zca-js uses it to pick the upload type). */
  readonly filename: `${string}.${string}`;
  readonly width?: number;
  readonly height?: number;
}

/** A Zalo sticker the bot can send (ids come from Zalo's sticker catalogue). */
export interface OutgoingSticker {
  readonly id: number;
  readonly cateId: number;
  readonly type: number;
  /** Label of the sticker as returned by Zalo (used for logs and history, may be empty). */
  readonly text: string;
}

/** Outgoing text message, with mentions already resolved to positions. */
export interface OutgoingMessage {
  readonly text: string;
  readonly mentions: readonly { readonly uid: string; readonly pos: number; readonly len: number }[];
}
export type { JsonPrimitive, JsonValue, JsonObject } from "./json.js";
