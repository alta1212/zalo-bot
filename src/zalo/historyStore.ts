import { z } from "zod";
import type { RedisClient } from "../redis/index.js";
import { safeParseJson } from "../redis/index.js";
import type { ChatMessage, ThreadRef } from "../types/index.js";

const chatMessageSchema = z.object({
  msgId: z.string(),
  cliMsgId: z.string(),
  thread: z.object({ kind: z.enum(["user", "group"]), id: z.string() }),
  senderId: z.string(),
  senderName: z.string(),
  text: z.string(),
  imageUrls: z.array(z.string()),
  links: z.array(z.string()).default([]),
  mentions: z.array(z.object({ uid: z.string(), pos: z.number(), len: z.number(), isAll: z.boolean() })),
  quote: z
    .object({
      msgId: z.string().nullable().default(null),
      ownerId: z.string(),
      ownerName: z.string().default(""),
      text: z.string(),
      imageUrls: z.array(z.string()).default([]),
      links: z.array(z.string()).default([]),
    })
    .nullable(),
  timestamp: z.number(),
  isSelf: z.boolean(),
});

const HISTORY_TTL_SEC = 60 * 60 * 24 * 14;

/**
 * Rolling per-thread message buffer in Redis (`zalo:history:{kind}:{threadId}`, newest first).
 * zca-js has no per-conversation history endpoint for 1-1 chats, so the bot records every
 * message it observes (incoming + its own replies) and reads context from here.
 */
export class HistoryStore {
  public constructor(
    private readonly redis: RedisClient,
    private readonly capacity: number,
  ) {}

  public async append(message: ChatMessage): Promise<void> {
    await this.appendMany(message.thread, [message]);
  }

  public async appendMany(thread: ThreadRef, messages: readonly ChatMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const key = historyKey(thread);
    const ordered = [...messages].sort((a, b) => a.timestamp - b.timestamp);
    const pipeline = this.redis.pipeline();
    pipeline.lpush(key, ...ordered.map((m) => JSON.stringify(m)));
    pipeline.ltrim(key, 0, this.capacity - 1);
    pipeline.expire(key, HISTORY_TTL_SEC);
    await pipeline.exec();
  }

  /** Returns up to `limit` messages, oldest first, de-duplicated by msgId. */
  public async recent(thread: ThreadRef, limit: number): Promise<ChatMessage[]> {
    const raw = await this.redis.lrange<string>(historyKey(thread), 0, this.capacity - 1);
    const seen = new Set<string>();
    const messages: ChatMessage[] = [];
    for (const item of raw) {
      const message = typeof item === "string" ? safeParseJson(item, chatMessageSchema) : null;
      if (!message || seen.has(message.msgId)) continue;
      seen.add(message.msgId);
      messages.push(message);
    }
    return messages
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-limit);
  }
}

function historyKey(thread: ThreadRef): string {
  return `zalo:history:${thread.kind}:${thread.id}`;
}
