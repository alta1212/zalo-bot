import {
  ThreadType,
  ZaloApiError,
  type API,
  type GetCloudMessageResponse,
  type GroupMessage,
  type Message,
  type SendMessageQuote,
  type MessageContent,
} from "zca-js";
import type { ChatMessage, OutgoingImage, OutgoingMessage, OutgoingSticker, Person, ThreadRef } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";
import type { HistoryStore } from "./historyStore.js";
import type { GroupDirectory, GroupMemberService } from "./members.js";
import { FriendService } from "./friends.js";
import { normalizeMessage } from "./normalize.js";
import type { StickerService } from "./stickers.js";

const log = childLogger("zalo.gateway");

const RAW_CACHE_SIZE = 500;
const SENT_IDS_SIZE = 300;
/** Safety cap on cloud-history pagination (50 messages per page); enough for a 200-message summary. */
const MAX_CLOUD_PAGES = 4;
/** Cap for date-range lookups, which may have to page back past newer messages (20 × 50 = 1000). */
const MAX_RANGE_PAGES = 20;

/** Result of `getMessagesInRange`. */
export interface HistoryRange {
  /** Messages inside the range, oldest first. */
  readonly messages: readonly ChatMessage[];
  /** True if history older than `from` was reached, i.e. nothing in the range is missing. */
  readonly complete: boolean;
  /** Timestamp of the oldest message the bot could load (null when none). */
  readonly oldestAvailable: number | null;
}

/** The Zalo operations handlers need, independent of zca-js wire types. */
export interface ZaloGateway {
  readonly self: Person;
  /** Normalises a raw zca-js message and remembers it so it can be quoted later. */
  ingest(message: Message): ChatMessage;
  /** Last `limit` messages of the thread (oldest first), excluding `excludeMsgId`. */
  getRecentMessages(thread: ThreadRef, limit: number, excludeMsgId: string): Promise<ChatMessage[]>;
  /**
   * Messages with `from <= timestamp <= to` (oldest first), excluding `excludeMsgId`. Groups page
   * back through Zalo cloud history (bounded); direct chats only have the Redis buffer.
   */
  getMessagesInRange(thread: ThreadRef, from: number, to: number, excludeMsgId: string): Promise<HistoryRange>;
  getGroupDirectory(groupId: string): Promise<GroupDirectory>;
  /** True if `userId` is a Zalo friend of the bot's account (cached friend list). */
  isFriend(userId: string): Promise<boolean>;
  /** Shows "… đang soạn tin" to the other people in the thread (lasts a few seconds on Zalo). */
  sendTyping(thread: ThreadRef): Promise<void>;
  /** Sends a text message (optionally quoting `replyTo`) and records it in history. */
  sendText(thread: ThreadRef, message: OutgoingMessage, replyTo?: ChatMessage): Promise<void>;
  /** Sends an image with an optional caption and records it in history. */
  sendImage(thread: ThreadRef, image: OutgoingImage, caption: string): Promise<void>;
  /** Sends several images in one message with an optional caption and records it in history. */
  sendImages(thread: ThreadRef, images: readonly OutgoingImage[], caption: string): Promise<void>;
  /** Stickers matching `keyword` in Zalo's sticker catalogue (empty when none matches). */
  findStickers(keyword: string): Promise<readonly OutgoingSticker[]>;
  /** Sends one sticker and records it in history. */
  sendSticker(thread: ThreadRef, sticker: OutgoingSticker): Promise<void>;
  /**
   * True if `msgId` was sent by the bot itself (selfListen echoes the bot's own sends back;
   * those must not be treated as messages typed by the account owner).
   */
  wasSentByBot(msgId: string): boolean;
}

export class ZcaGateway implements ZaloGateway {
  private readonly rawById = new Map<string, Message>();
  private readonly sentIds = new Set<string>();
  private readonly friends: FriendService;

  public constructor(
    private readonly api: API,
    public readonly self: Person,
    private readonly history: HistoryStore,
    private readonly members: GroupMemberService,
    private readonly stickers: StickerService,
  ) {
    this.friends = new FriendService(api);
  }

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
        const messages = (await this.fetchGroupCloudMessages(thread.id, limit + 1))
          .map((raw) => normalizeMessage(raw, this.self))
          .filter((m) => m.msgId !== excludeMsgId)
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-limit);
        if (messages.length > 0) return messages;
      } catch (error: unknown) {
        log.warn({ err: toError(error), groupId: thread.id }, "getCloudMessage failed, using local buffer");
      }
    }
    const buffered = await this.history.recent(thread, limit + 1);
    return buffered.filter((m) => m.msgId !== excludeMsgId).slice(-limit);
  }

  public async getMessagesInRange(
    thread: ThreadRef,
    from: number,
    to: number,
    excludeMsgId: string,
  ): Promise<HistoryRange> {
    let all: ChatMessage[] | null = null;
    if (thread.kind === "group") {
      try {
        all = (await this.fetchGroupCloudMessages(thread.id, Number.MAX_SAFE_INTEGER, MAX_RANGE_PAGES, from)).map((raw) =>
          normalizeMessage(raw, this.self),
        );
        if (all.length === 0) all = null;
      } catch (error: unknown) {
        log.warn({ err: toError(error), groupId: thread.id }, "getCloudMessage failed, using local buffer");
      }
    }
    all ??= await this.history.recent(thread, Number.MAX_SAFE_INTEGER);

    const sorted = all.filter((m) => m.msgId !== excludeMsgId).sort((a, b) => a.timestamp - b.timestamp);
    const oldestAvailable = sorted[0]?.timestamp ?? null;
    return {
      messages: sorted.filter((m) => m.timestamp >= from && m.timestamp <= to),
      complete: oldestAvailable !== null && oldestAvailable < from,
      oldestAvailable,
    };
  }

  /**
   * Loads at least `count` group messages (newest first pages) from Zalo's cloud message service.
   * Each page holds up to 50 messages; older pages are requested with the previous `lastMsgId`/`isOld`.
   * Stops early when the server has nothing more (`hasMore = 0`, filtered/empty page, or error -69).
   */
  private async fetchGroupCloudMessages(
    groupId: string,
    count: number,
    maxPages: number = MAX_CLOUD_PAGES,
    stopBefore?: number,
  ): Promise<GroupMessage[]> {
    let page = await this.api.getCloudMessage(groupId);
    const collected: GroupMessage[] = [...page.groupMsgs];
    const reachedStop = (): boolean =>
      stopBefore !== undefined && collected.some((m) => Number(m.data.ts) < stopBefore);

    for (
      let i = 1;
      i < maxPages && collected.length < count && !reachedStop() && page.hasMore === 1 && page.lastMsgId;
      i++
    ) {
      let next: GetCloudMessageResponse;
      try {
        next = await this.api.getCloudMessage(groupId, page.lastMsgId, { isOld: page.isOld });
      } catch (error: unknown) {
        // -69 "Stop retry" = nothing more to load; keep what we already have.
        if (error instanceof ZaloApiError && error.code === -69) break;
        throw error;
      }
      if (next.groupMsgs.length === 0 && (next.isFiltered === 1 || next.lastMsgId === page.lastMsgId)) break;
      collected.push(...next.groupMsgs);
      page = next;
    }
    return collected;
  }

  public async sendTyping(thread: ThreadRef): Promise<void> {
    await this.api.sendTypingEvent(thread.id, threadTypeOf(thread));
  }

  public getGroupDirectory(groupId: string): Promise<GroupDirectory> {
    return this.members.getDirectory(this.api, groupId);
  }

  public isFriend(userId: string): Promise<boolean> {
    return this.friends.isFriend(userId);
  }

  /** Called when the friend list changed (accepted request, friend added/removed). */
  public invalidateFriends(): void {
    this.friends.invalidate();
  }

  public async sendText(thread: ThreadRef, message: OutgoingMessage, replyTo?: ChatMessage): Promise<void> {
    const content: MessageContent = { msg: message.text };
    if (thread.kind === "group" && message.mentions.length > 0) {
      content.mentions = message.mentions.map((m) => ({ uid: m.uid, pos: m.pos, len: m.len }));
    }
    const quote = replyTo ? this.toQuote(replyTo.msgId) : null;
    if (quote) content.quote = quote;

    const result = await this.api.sendMessage(content, thread.id, threadTypeOf(thread));
    const msgId = result.message ? String(result.message.msgId) : `local-${Date.now()}`;
    this.rememberSent([msgId]);

    await this.history.append({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: message.text,
      imageUrls: [],
      links: [],
      mentions: message.mentions.map((m) => ({ ...m, isAll: m.uid === "-1" })),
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

  public sendImage(thread: ThreadRef, image: OutgoingImage, caption: string): Promise<void> {
    return this.sendImages(thread, [image], caption);
  }

  public async sendImages(thread: ThreadRef, images: readonly OutgoingImage[], caption: string): Promise<void> {
    if (images.length === 0) return;
    const content: MessageContent = {
      msg: caption,
      attachments: images.map((image) => ({
        data: image.data,
        filename: image.filename,
        metadata: {
          totalSize: image.data.length,
          ...(image.width !== undefined ? { width: image.width } : {}),
          ...(image.height !== undefined ? { height: image.height } : {}),
        },
      })),
    };
    const result = await this.api.sendMessage(content, thread.id, threadTypeOf(thread));
    const ids = [result.message, ...result.attachment].flatMap((r) => (r ? [String(r.msgId)] : []));
    this.rememberSent(ids);

    const msgId = ids[0] ?? `local-${Date.now()}`;
    const label = images.length > 1 ? `[${images.length} ảnh]` : "[ảnh]";
    await this.history.append({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: caption ? `${label} ${caption}` : label,
      imageUrls: [],
      links: [],
      mentions: [],
      quote: null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }

  public findStickers(keyword: string): Promise<readonly OutgoingSticker[]> {
    return this.stickers.find(this.api, keyword);
  }

  public async sendSticker(thread: ThreadRef, sticker: OutgoingSticker): Promise<void> {
    const result = await this.api.sendSticker(
      { id: sticker.id, cateId: sticker.cateId, type: sticker.type },
      thread.id,
      threadTypeOf(thread),
    );
    const msgId = String(result.msgId);
    this.rememberSent([msgId]);

    await this.history.append({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: sticker.text ? `[sticker: ${sticker.text}]` : "[sticker]",
      imageUrls: [],
      links: [],
      mentions: [],
      quote: null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }

  public wasSentByBot(msgId: string): boolean {
    return this.sentIds.has(msgId);
  }

  private rememberSent(ids: readonly string[]): void {
    for (const id of ids) this.sentIds.add(id);
    while (this.sentIds.size > SENT_IDS_SIZE) {
      const oldest = this.sentIds.values().next();
      if (oldest.done) break;
      this.sentIds.delete(oldest.value);
    }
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

function threadTypeOf(thread: ThreadRef): ThreadType {
  return thread.kind === "group" ? ThreadType.Group : ThreadType.User;
}
