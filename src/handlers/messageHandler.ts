import {
  AllModelsExhaustedError,
  buildMessages,
  buildSystemInstruction,
  chatHistoryToolDeclaration,
  imageSearchToolDeclaration,
  memoryToolDeclarations,
  runConversation,
  stickerToolDeclaration,
  type AiClient,
} from "../ai/index.js";
import type { AdminController, BotStats } from "../admin/index.js";
import type { AppConfig } from "../config/index.js";
import {
  fetchQrImage,
  formatVnd,
  parseAdminCommand,
  parseQrCommand,
  QR_USAGE,
  stripMentions,
  type QrCommand,
} from "../commands/index.js";
import type { MemoryStore } from "../rag/index.js";
import type { ImageSearch } from "../search/index.js";
import type { Notifier } from "../telegram/index.js";
import type { ChatMessage, Person } from "../types/index.js";
import type { HistoryStore, IncomingMessageHandler, ZaloGateway } from "../zalo/index.js";
import { childLogger } from "../logger/index.js";
import { KeyedSerialQueue, Throttle, toError } from "../utils/index.js";
import { createHistoryTool } from "./historyTool.js";
import { renderReply } from "./mentions.js";
import { createImageTool } from "./imageTools.js";
import { createStickerTool } from "./stickerTools.js";
import { createToolExecutor } from "./memoryTools.js";
import { buildPromptInputs, resolveQuote } from "./promptInputs.js";
import { shouldRespond } from "./trigger.js";

const log = childLogger("handlers");

const TIME_ZONE = "Asia/Ho_Chi_Minh";
const OVERLOAD_ALERT_INTERVAL_MS = 10 * 60_000;
/** Zalo hides the typing indicator after a few seconds, so it is re-sent at this interval. */
const TYPING_INTERVAL_MS = 3_000;
const TYPING_ALERT_INTERVAL_MS = 10 * 60_000;
const OVERLOAD_REPLY = "Bot đang quá tải, thử lại sau ít phút nhé 🙏";
const ERROR_REPLY = "Xin lỗi, mình gặp lỗi khi xử lý tin nhắn này. Bạn thử lại sau nhé.";
const EMPTY_REPLY = "Mình chưa có câu trả lời phù hợp, bạn nói rõ hơn được không?";
const NOT_FRIEND_REPLY = "Phải là bạn bè để chat nha 🙏 Kết bạn Zalo với mình rồi nhắn lại nhé!";
/** A stranger gets the "add me as a friend" reply at most once per this interval (no spam loop). */
const NOT_FRIEND_REPLY_INTERVAL_MS = 10 * 60_000;
const FRIEND_CHECK_ALERT_INTERVAL_MS = 30 * 60_000;

export interface MessageHandlerDeps {
  readonly config: Pick<
    AppConfig,
    | "BOT_TRIGGER"
    | "BOT_NAMES"
    | "HISTORY_LIMIT"
    | "MAX_CONTEXT_IMAGES"
    | "QR_API_URL"
    | "QR_MEME_API_URL"
    | "CODEX_WEB_SEARCH"
    | "BOT_STICKERS"
    | "DM_FRIENDS_ONLY"
  >;
  readonly ai: AiClient;
  readonly memory: MemoryStore;
  readonly history: HistoryStore;
  readonly notifier: Notifier;
  /** `null` disables the search_images tool. */
  readonly imageSearch: ImageSearch | null;
  readonly stats: BotStats;
  /** Runs /status, /logout, /help typed by the account owner (replies go to Telegram). */
  readonly admin: AdminController;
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
  const notFriendReplies = new Throttle(NOT_FRIEND_REPLY_INTERVAL_MS);

  const record = async (message: ChatMessage): Promise<void> => {
    try {
      await deps.history.append(message);
    } catch (error: unknown) {
      log.warn({ err: toError(error), msgId: message.msgId }, "Failed to record message in history buffer");
    }
  };

  return async (message: ChatMessage, gateway: ZaloGateway): Promise<void> => {
    const threadKey = `${message.thread.kind}:${message.thread.id}`;

    // Messages from the bot's own Zalo account: either the bot's own sends echoed back by
    // selfListen (ignore), or something the account owner typed by hand.
    if (message.isSelf || message.senderId === gateway.self.id) {
      if (gateway.wasSentByBot(message.msgId)) return;
      await record(message);
      // /status, /logout, /help work from any chat; the answer goes to Telegram only.
      const adminCommand = parseAdminCommand(stripMentions(message));
      if (adminCommand) {
        await deps.admin.run(adminCommand, "zalo");
        return;
      }
      // The owner can use /qr in direct chats only; owner messages never go to the AI.
      if (message.thread.kind === "user") {
        const command = parseQrCommand(message);
        if (command) await queue.run(threadKey, () => handleQrCommand(deps, gateway, message, command, true));
      }
      return;
    }

    await record(message);
    deps.stats.increment("messagesReceived");

    const triggered = shouldRespond(message, {
      mode: deps.config.BOT_TRIGGER,
      bot: gateway.self,
      aliases: deps.config.BOT_NAMES,
    });
    if (!triggered) return;

    const command = parseQrCommand(message);
    if (command) {
      await queue.run(threadKey, () => handleQrCommand(deps, gateway, message, command, false));
      return;
    }

    if (message.thread.kind === "user" && deps.config.DM_FRIENDS_ONLY) {
      const allowed = await isFriendOrUnknown(deps, gateway, message.senderId);
      if (!allowed) {
        deps.stats.increment("strangersBlocked");
        log.info({ senderId: message.senderId, msgId: message.msgId }, "Direct message from a non-friend, not sent to AI");
        if (notFriendReplies.tryAcquire(message.senderId)) {
          await queue.run(threadKey, () =>
            safeSend(() => gateway.sendText(message.thread, { text: NOT_FRIEND_REPLY, mentions: [] }), {
              thread: message.thread,
              msgId: message.msgId,
            }),
          );
        }
        return;
      }
    }

    await queue.run(threadKey, () => processMessage(deps, gateway, message));
  };
}

/**
 * Friend check for direct chats. If Zalo's friend list cannot be loaded the message is let through
 * (a broken API must not lock real friends out) and the failure is reported on Telegram.
 */
async function isFriendOrUnknown(deps: MessageHandlerDeps, gateway: ZaloGateway, userId: string): Promise<boolean> {
  try {
    return await gateway.isFriend(userId);
  } catch (error: unknown) {
    const err = toError(error);
    log.error({ err, userId }, "Friend check failed, allowing the message");
    await deps.notifier.sendThrottled(
      "zalo-friend-check",
      `⚠️ Không tải được danh sách bạn bè Zalo (${err.message}). Tạm thời cho mọi người chat riêng với AI.`,
      FRIEND_CHECK_ALERT_INTERVAL_MS,
    );
    return true;
  }
}

/**
 * `/qr <amount>`: fetches the payment QR image and sends it to the thread, without the AI.
 * When the account owner typed the command, problems are reported on Telegram instead of in
 * the chat (the other person should not see usage hints or errors).
 */
async function handleQrCommand(
  deps: MessageHandlerDeps,
  gateway: ZaloGateway,
  message: ChatMessage,
  command: QrCommand,
  fromOwner: boolean,
): Promise<void> {
  const logCtx = { thread: message.thread, msgId: message.msgId, fromOwner, variant: command.variant };
  const commandName = command.variant === "meme" ? "/qr-meme" : "/qr";
  const replyTo = message.thread.kind === "group" ? message : undefined;

  if (command.kind === "invalid") {
    log.info({ ...logCtx, input: command.input }, "Invalid /qr amount");
    if (fromOwner) {
      await deps.notifier.sendText(`⚠️ Lệnh ${commandName} không hợp lệ ("${command.input}"). ${QR_USAGE}`);
    } else {
      await safeSend(() => gateway.sendText(message.thread, { text: QR_USAGE, mentions: [] }, replyTo), logCtx);
    }
    return;
  }

  try {
    const apiUrl = command.variant === "meme" ? deps.config.QR_MEME_API_URL : deps.config.QR_API_URL;
    const image = await fetchQrImage(apiUrl, command.amount);
    await gateway.sendImage(message.thread, image, `QR chuyển khoản ${formatVnd(command.amount)}`);
    log.info({ ...logCtx, amount: command.amount }, "QR image sent");
  } catch (error: unknown) {
    const err = toError(error);
    log.error({ ...logCtx, err, amount: command.amount }, "Failed to send QR image");
    if (fromOwner) {
      await deps.notifier.sendText(`❗ Không gửi được ${commandName} ${formatVnd(command.amount)}: ${err.message}`);
    } else {
      await safeSend(
        () => gateway.sendText(message.thread, { text: "Không tạo được mã QR lúc này, bạn thử lại sau nhé.", mentions: [] }, replyTo),
        logCtx,
      );
    }
  }
}

async function safeSend(send: () => Promise<void>, logCtx: Record<string, unknown>): Promise<void> {
  try {
    await send();
  } catch (error: unknown) {
    log.error({ ...logCtx, err: toError(error) }, "Failed to send reply");
  }
}

async function processMessage(deps: MessageHandlerDeps, gateway: ZaloGateway, message: ChatMessage): Promise<void> {
  const startedAt = Date.now();
  const logCtx = { thread: message.thread, msgId: message.msgId, senderId: message.senderId };
  log.info(logCtx, "Processing message");
  const stopTyping = startTyping(deps, gateway, message);

  try {
    const timings: Record<string, number> = {};
    const timed = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
      const stepStartedAt = Date.now();
      try {
        return await run();
      } finally {
        timings[step] = Date.now() - stepStartedAt;
      }
    };

    // Group members and history are independent: load them in parallel.
    const [context, recent] = await Promise.all([
      timed("membersMs", () => loadThreadContext(gateway, message)),
      timed("historyMs", () => gateway.getRecentMessages(message.thread, deps.config.HISTORY_LIMIT + 5, message.msgId)),
    ]);
    // Only messages up to the triggering one: anything newer must not push it out of the "reply to" slot.
    const history = recent
      .filter((past) => past.timestamp <= message.timestamp)
      .slice(-deps.config.HISTORY_LIMIT);
    for (const past of history) if (!context.names.has(past.senderId)) context.names.set(past.senderId, past.senderName);

    const quote = resolveQuote(message, history);
    if (quote && !context.names.has(quote.ownerId)) context.names.set(quote.ownerId, quote.ownerName);
    const inputs = await timed("inputsMs", () =>
      buildPromptInputs(history, message, quote, deps.config.MAX_CONTEXT_IMAGES),
    );

    const resolveName = (id: string): string =>
      id === gateway.self.id ? `${gateway.self.name} (bạn)` : context.names.get(id) ?? id;
    const systemInstruction = buildSystemInstruction({
      thread: message.thread,
      bot: gateway.self,
      sender: context.sender,
      members: context.members,
      now: new Date(),
      timeZone: TIME_ZONE,
      imageSearch: deps.imageSearch !== null,
      webSearch: deps.config.CODEX_WEB_SEARCH,
      stickers: deps.config.BOT_STICKERS,
    });
    const input = buildMessages(inputs.history, inputs.current, resolveName, TIME_ZONE);

    const imageTool = createImageTool({ thread: message.thread, imageSearch: deps.imageSearch, notifier: deps.notifier });
    const stickerTool = createStickerTool({ thread: message.thread, gateway });
    const historyTool = createHistoryTool({
      gateway,
      message,
      names: context.names,
      timeZone: TIME_ZONE,
      onUse: () => deps.stats.increment("summaries"),
    });
    const executor = {
      ...createToolExecutor({
        thread: message.thread,
        sender: context.sender,
        mentioned: context.mentioned,
        names: context.names,
        memory: deps.memory,
      }),
      searchImages: imageTool.searchImages,
      getStickers: stickerTool.getStickers,
      getChatHistory: historyTool.getChatHistory,
    };
    const tools = [
      ...memoryToolDeclarations,
      chatHistoryToolDeclaration,
      ...(deps.imageSearch ? [imageSearchToolDeclaration] : []),
      ...(deps.config.BOT_STICKERS ? [stickerToolDeclaration] : []),
    ];

    const result = await timed("aiMs", () => runConversation(deps.ai, {
        systemInstruction,
        input,
        executor,
        tools,
        webSearch: deps.config.CODEX_WEB_SEARCH,
      }));
    deps.stats.recordReply(result.model);
    const reply = renderReply(result.text.length > 0 ? result.text : EMPTY_REPLY, message.thread.kind, context.names);
    await timed("sendMs", () =>
      gateway.sendText(message.thread, reply, message.thread.kind === "group" ? message : undefined),
    );
    for (const sticker of stickerTool.stickers) {
      // The text reply is already out: a sticker failure must not turn into an error reply.
      try {
        await timed("stickerMs", () => gateway.sendSticker(message.thread, sticker));
      } catch (error: unknown) {
        log.warn({ ...logCtx, err: toError(error), stickerId: sticker.id }, "Failed to send sticker");
      }
    }
    if (imageTool.images.length > 0) {
      // The text reply is already out: an image failure is reported, not turned into an error reply.
      try {
        await timed("imagesMs", () => gateway.sendImages(message.thread, imageTool.images, ""));
      } catch (error: unknown) {
        const err = toError(error);
        log.error({ ...logCtx, err, images: imageTool.images.length }, "Failed to send searched images");
        await deps.notifier.sendText(
          `❗ Không gửi được ${imageTool.images.length} ảnh tìm được vào ${message.thread.kind} ${message.thread.id}: ${err.message}`,
        );
      }
    }

    log.info(
      {
        ...logCtx,
        model: result.model,
        steps: result.steps,
        tools: result.toolCalls,
        webSearches: result.webSearches,
        sentImages: imageTool.images.length,
        sentStickers: stickerTool.stickers.length,
        historySize: history.length,
        images:
          inputs.current.images.length +
          (inputs.current.quoted?.images.length ?? 0) +
          inputs.history.reduce((n, m) => n + m.images.length, 0),
        ...timings,
        ms: Date.now() - startedAt,
      },
      "Reply sent",
    );
  } catch (error: unknown) {
    stopTyping();
    await handleFailure(deps, gateway, message, error);
  } finally {
    stopTyping();
  }
}

/**
 * Sends the typing indicator now and every `TYPING_INTERVAL_MS` until the returned stop function
 * is called. Failures never affect the reply; they are logged and reported to Telegram (throttled,
 * since a broken endpoint would otherwise alert every few seconds).
 */
function startTyping(deps: MessageHandlerDeps, gateway: ZaloGateway, message: ChatMessage): () => void {
  let stopped = false;
  const send = (): void => {
    if (stopped) return;
    gateway.sendTyping(message.thread).catch(async (error: unknown) => {
      const err = toError(error);
      log.warn({ err, thread: message.thread, msgId: message.msgId }, "Failed to send typing indicator");
      await deps.notifier.sendThrottled(
        "zalo-typing",
        `⚠️ Không gửi được trạng thái "đang soạn tin" (${message.thread.kind} ${message.thread.id}): ${err.message}`,
        TYPING_ALERT_INTERVAL_MS,
      );
    });
  };

  send();
  const timer = setInterval(send, TYPING_INTERVAL_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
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

async function handleFailure(
  deps: MessageHandlerDeps,
  gateway: ZaloGateway,
  message: ChatMessage,
  error: unknown,
): Promise<void> {
  const err = toError(error);
  const overloaded = error instanceof AllModelsExhaustedError;
  deps.stats.recordFailure(err.message);
  log.error({ err, thread: message.thread, msgId: message.msgId, overloaded }, "Failed to handle message");

  if (overloaded) {
    await deps.notifier.sendThrottled(
      "ai-exhausted",
      `🚨 Codex quá tải / lỗi: mọi model đều không dùng được (${error.models.join(" → ")}) — kiểm tra codex-as-api (quota/login). Bot đang trả lời "quá tải" cho người dùng.`,
      OVERLOAD_ALERT_INTERVAL_MS,
    );
  } else {
    await deps.notifier.sendText(
      `❗ Lỗi khi xử lý tin nhắn (${message.thread.kind} ${message.thread.id}, msgId ${message.msgId}) từ ${message.senderName}: ${err.message}`,
    );
  }

  try {
    await gateway.sendText(
      message.thread,
      { text: overloaded ? OVERLOAD_REPLY : ERROR_REPLY, mentions: [] },
      message.thread.kind === "group" ? message : undefined,
    );
  } catch (sendError: unknown) {
    const sendErr = toError(sendError);
    log.error({ err: sendErr, thread: message.thread }, "Failed to send fallback reply");
    await deps.notifier.sendText(
      `❗ Không gửi được tin báo lỗi vào ${message.thread.kind} ${message.thread.id}: ${sendErr.message}`,
    );
  }
}
