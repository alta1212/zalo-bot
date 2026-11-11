import { ThreadType, type API, type Message, type SendMessageQuote, type MessageContent } from "zca-js";
import type { ChatMessage, OutgoingMessage, Person, ThreadRef } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";
import type { HistoryStore } from "./historyStore.js";
import type { GroupDirectory, GroupMemberService } from "./members.js";
import { normalizeMessage } from "./normalize.js";

const log = childLogger("zalo.gateway");

const RAW_CACHE_SIZE = 500;

/** The Zalo operations handlers need, independent of zca-js wire types. */
export interface ZaloGateway {
  readonly self: Person;
  /** Normalises a raw zca-js message and remembers it so it can be quoted later. */
  ingest(message: Message): ChatMessage;
  /** Last `limit` messages of the thread (oldest first), excluding `excludeMsgId`. */
  getRecentMessages(thread: ThreadRef, limit: number, excludeMsgId: string): Promise<ChatMessage[]>;
  getGroupDirectory(groupId: string): Promise<GroupDirectory>;
  /** Sends a text message (optionally quoting `replyTo`) and records it in history. */
  sendText(thread: ThreadRef, message: OutgoingMessage, replyTo?: ChatMessage): Promise<void>;
}

export class ZcaGateway implements ZaloGateway {
  private readonly rawById = new Map<string, Message>();

  public constructor(
    private readonly api: API,
    public readonly self: Person,
    private readonly history: HistoryStore,
    private readonly members: GroupMemberService,
  ) {}

  public ingest(message: Message): ChatMessage {
    const normalized = normalizeMessage(message, this.self);
    this.rawById.set(normalized.msgId, message);
    if (this.rawById.size > RAW_CACHE_SIZE) {
      const oldest = this.rawById.keys().next();
      if (!oldest.done) this.rawById.delete(oldest.value);
    }
    return normalized;
  }

  public async getRecentMessages(thread: ThreadRef, limit: number, excludeMsgId: string): Promise<ChatMessage[]> {
    if (thread.kind === "group") {
      try {
        const response = await this.api.getGroupChatHistory(thread.id, limit + 1);
        const messages = response.groupMsgs
          .map((raw) => normalizeMessage(raw, this.self))
          .filter((m) => m.msgId !== excludeMsgId)
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-limit);
        if (messages.length > 0) return messages;
      } catch (error: unknown) {
        log.warn({ err: toError(error), groupId: thread.id }, "getGroupChatHistory failed, using local buffer");
      }
    }
    const buffered = await this.history.recent(thread, limit + 1);
    return buffered.filter((m) => m.msgId !== excludeMsgId).slice(-limit);
  }

  public getGroupDirectory(groupId: string): Promise<GroupDirectory> {
    return this.members.getDirectory(this.api, groupId);
  }

  public async sendText(thread: ThreadRef, message: OutgoingMessage, replyTo?: ChatMessage): Promise<void> {
    const content: MessageContent = { msg: message.text };
    if (thread.kind === "group" && message.mentions.length > 0) {
      content.mentions = message.mentions.map((m) => ({ uid: m.uid, pos: m.pos, len: m.len }));
    }
    const quote = replyTo ? this.toQuote(replyTo.msgId) : null;
    if (quote) content.quote = quote;

    const type = thread.kind === "group" ? ThreadType.Group : ThreadType.User;
    const result = await this.api.sendMessage(content, thread.id, type);
    const msgId = result.message ? String(result.message.msgId) : `local-${Date.now()}`;

    await this.history.append({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: message.text,
      imageUrls: [],
      links: [],
      mentions: message.mentions.map((m) => ({ ...m, isAll: false })),
      quote: replyTo
        ? {
            msgId: replyTo.msgId,
            ownerId: replyTo.senderId,
            ownerName: replyTo.senderName,
            text: replyTo.text,
            imageUrls: replyTo.imageUrls,
            links: replyTo.links,
          }
        : null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }

  private toQuote(msgId: string): SendMessageQuote | null {
    const raw = this.rawById.get(msgId);
    if (!raw) return null;
    const data = raw.data;
    // zca-js cannot quote some rich "webchat" payloads; fall back to no quote.
    if (typeof data.content !== "string" && data.msgType === "webchat") return null;
    return {
      content: data.content,
      msgType: data.msgType,
      propertyExt: data.propertyExt,
      uidFrom: data.uidFrom,
      msgId: data.msgId,
      cliMsgId: data.cliMsgId,
      ts: data.ts,
      ttl: data.ttl,
    };
  }
}
