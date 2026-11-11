import {
  AllKeysExhaustedError,
  buildContents,
  buildSystemInstruction,
  runConversation,
  type AiClient,
  type PromptImage,
  type PromptMessage,
} from "../ai/index.js";
import type { AppConfig } from "../config/index.js";
import type { MemoryStore } from "../rag/index.js";
import type { Notifier } from "../telegram/index.js";
import type { ChatMessage, Person } from "../types/index.js";
import { downloadImage, type HistoryStore, type IncomingMessageHandler, type ZaloGateway } from "../zalo/index.js";
import { childLogger } from "../logger/index.js";
import { KeyedSerialQueue, toError } from "../utils/index.js";
import { renderReply } from "./mentions.js";
import { createToolExecutor } from "./memoryTools.js";
import { shouldRespond } from "./trigger.js";

const log = childLogger("handlers");

const TIME_ZONE = "Asia/Ho_Chi_Minh";
const OVERLOAD_ALERT_INTERVAL_MS = 10 * 60_000;
const OVERLOAD_REPLY = "Bot đang quá tải, thử lại sau ít phút nhé 🙏";
const ERROR_REPLY = "Xin lỗi, mình gặp lỗi khi xử lý tin nhắn này. Bạn thử lại sau nhé.";
const EMPTY_REPLY = "Mình chưa có câu trả lời phù hợp, bạn nói rõ hơn được không?";

export interface MessageHandlerDeps {
  readonly config: Pick<AppConfig, "BOT_TRIGGER" | "BOT_NAMES" | "HISTORY_LIMIT" | "MAX_CONTEXT_IMAGES">;
  readonly ai: AiClient;
  readonly memory: MemoryStore;
  readonly history: HistoryStore;
  readonly notifier: Notifier;
}

interface ThreadContext {
  readonly sender: Person;
  readonly mentioned: readonly Person[];
  readonly members: readonly Person[];
  readonly names: Map<string, string>;
}

/** Creates the handler invoked for every incoming Zalo message (group + direct). */
export function createMessageHandler(deps: MessageHandlerDeps): IncomingMessageHandler {
  const queue = new KeyedSerialQueue();

  return async (message: ChatMessage, gateway: ZaloGateway): Promise<void> => {
    if (message.isSelf || message.senderId === gateway.self.id) return;

    try {
      await deps.history.append(message);
    } catch (error: unknown) {
      log.warn({ err: toError(error), msgId: message.msgId }, "Failed to record message in history buffer");
    }

    const triggered = shouldRespond(message, {
      mode: deps.config.BOT_TRIGGER,
      bot: gateway.self,
      aliases: deps.config.BOT_NAMES,
    });
    if (!triggered) return;

    const threadKey = `${message.thread.kind}:${message.thread.id}`;
    await queue.run(threadKey, () => processMessage(deps, gateway, message));
  };
}

async function processMessage(deps: MessageHandlerDeps, gateway: ZaloGateway, message: ChatMessage): Promise<void> {
  const startedAt = Date.now();
  const logCtx = { thread: message.thread, msgId: message.msgId, senderId: message.senderId };
  log.info(logCtx, "Processing message");

  try {
    const context = await loadThreadContext(gateway, message);
    const history = await gateway.getRecentMessages(message.thread, deps.config.HISTORY_LIMIT, message.msgId);
    for (const past of history) if (!context.names.has(past.senderId)) context.names.set(past.senderId, past.senderName);

    const promptMessages = await attachImages([...history, message], deps.config.MAX_CONTEXT_IMAGES);
    const current = promptMessages[promptMessages.length - 1];
    if (!current) throw new Error("Prompt building produced no messages");

    const resolveName = (id: string): string => context.names.get(id) ?? id;
    const systemInstruction = buildSystemInstruction({
      thread: message.thread,
      bot: gateway.self,
      sender: context.sender,
      members: context.members,
      now: new Date(),
      timeZone: TIME_ZONE,
    });
    const contents = buildContents(promptMessages.slice(0, -1), current, resolveName, TIME_ZONE);

    const executor = createToolExecutor({
      thread: message.thread,
      sender: context.sender,
      mentioned: context.mentioned,
      names: context.names,
      memory: deps.memory,
    });

    const result = await runConversation(deps.ai, { systemInstruction, contents, executor });
    const reply = renderReply(result.text.length > 0 ? result.text : EMPTY_REPLY, message.thread.kind, context.names);
    await gateway.sendText(message.thread, reply, message.thread.kind === "group" ? message : undefined);

    log.info(
      { ...logCtx, model: result.model, steps: result.steps, tools: result.toolCalls, ms: Date.now() - startedAt },
      "Reply sent",
    );
  } catch (error: unknown) {
    await handleFailure(deps, gateway, message, error);
  }
}

async function loadThreadContext(gateway: ZaloGateway, message: ChatMessage): Promise<ThreadContext> {
  const names = new Map<string, string>([[gateway.self.id, gateway.self.name]]);
  let members: Person[] = [];

  if (message.thread.kind === "group") {
    try {
      const directory = await gateway.getGroupDirectory(message.thread.id);
      members = [...directory.members];
      for (const member of members) names.set(member.id, member.name);
    } catch (error: unknown) {
      log.warn({ err: toError(error), groupId: message.thread.id }, "Failed to load group members");
    }
  }

  // The sender's live display name wins over a cached one.
  const sender: Person = { id: message.senderId, name: names.get(message.senderId) ?? message.senderName };
  names.set(sender.id, sender.name);

  const mentioned: Person[] =
    message.thread.kind === "group"
      ? message.mentions
          .filter((m) => !m.isAll && m.uid !== gateway.self.id)
          .map((m) => ({ id: m.uid, name: names.get(m.uid) ?? m.uid }))
      : [];

  return { sender, mentioned, members, names };
}

/** Downloads the most recent images (up to `maxImages`) and pairs them with their messages. */
async function attachImages(messages: readonly ChatMessage[], maxImages: number): Promise<PromptMessage[]> {
  const wanted: { index: number; url: string }[] = [];
  for (let i = messages.length - 1; i >= 0 && wanted.length < maxImages; i -= 1) {
    const message = messages[i];
    if (!message || message.isSelf) continue;
    for (const url of message.imageUrls) {
      if (wanted.length >= maxImages) break;
      wanted.push({ index: i, url });
    }
  }

  const downloaded = await Promise.all(wanted.map(async (w) => ({ ...w, image: await downloadImage(w.url) })));
  const imagesByIndex = new Map<number, PromptImage[]>();
  for (const item of downloaded) {
    if (!item.image) continue;
    const list = imagesByIndex.get(item.index) ?? [];
    list.push(item.image);
    imagesByIndex.set(item.index, list);
  }
  return messages.map((message, index) => ({ message, images: imagesByIndex.get(index) ?? [] }));
}

async function handleFailure(
  deps: MessageHandlerDeps,
  gateway: ZaloGateway,
  message: ChatMessage,
  error: unknown,
): Promise<void> {
  const err = toError(error);
  const overloaded = error instanceof AllKeysExhaustedError;
  log.error({ err, thread: message.thread, msgId: message.msgId, overloaded }, "Failed to handle message");

  if (overloaded) {
    await deps.notifier.sendThrottled(
      "gemini-exhausted",
      `🚨 Gemini quá tải: mọi API key đều bị giới hạn (${error.models.join(" → ")}). Bot đang trả lời "quá tải" cho người dùng.`,
      OVERLOAD_ALERT_INTERVAL_MS,
    );
  }

  try {
    await gateway.sendText(
      message.thread,
      { text: overloaded ? OVERLOAD_REPLY : ERROR_REPLY, mentions: [] },
      message.thread.kind === "group" ? message : undefined,
    );
  } catch (sendError: unknown) {
    log.error({ err: toError(sendError), thread: message.thread }, "Failed to send fallback reply");
  }
}
