/**
 * Giả lập hội thoại Zalo (không kết nối Zalo) chạy qua đúng pipeline thật:
 * trigger → lịch sử + ảnh → Codex (codex-as-api) → tools (Upstash Redis) → render mention.
 *
 *   npm run simulate                 # chạy tất cả kịch bản
 *   npm run simulate -- group        # chỉ kịch bản "group"
 *   npm run simulate -- --prompt     # in prompt đầy đủ ở MỌI lượt (mặc định chỉ lượt đầu)
 *   npm run simulate -- --keep       # giữ lại dữ liệu test trong Redis
 *   npm run simulate -- --delay=15   # nghỉ 15s giữa các lượt (tránh 429)
 *
 * Dữ liệu ghi vào Redis dùng threadId "sim-<timestamp>" riêng và được xoá khi chạy xong.
 * Không gửi gì lên Telegram (notifier giả chỉ in ra màn hình).
 */
import { createServer, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { stdout } from "node:process";
import type { AddressInfo } from "node:net";
import { AdminController, BotStats } from "../../src/admin/index.js";
import { CodexClient, type AiClient, type AiRequest, type AiResponse, type InputItem } from "../../src/ai/index.js";
import { EmbeddedCodex } from "../../src/codex/embedded.js";
import { loadConfig, ConfigError } from "../../src/config/index.js";
import { createMessageHandler } from "../../src/handlers/index.js";
import { setLogLevel } from "../../src/logger/index.js";
import { MemoryStore, threadPrefix } from "../../src/rag/index.js";
import { createRedisClient, type RedisClient } from "../../src/redis/index.js";
import { TavilyImageSearch, type ImageSearch } from "../../src/search/index.js";
import type { Notifier } from "../../src/telegram/index.js";
import type {
  ChatMessage,
  MessageQuote,
  OutgoingImage,
  OutgoingMessage,
  OutgoingSticker,
  Person,
  ThreadRef,
} from "../../src/types/index.js";
import { extractUrls } from "../../src/zalo/normalize.js";
import { HistoryStore, type GroupDirectory, type HistoryRange, type ZaloGateway } from "../../src/zalo/index.js";
import { scenarios, type Scenario, type ScenarioMessage } from "./scenarios.js";

const IMAGES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "images");
const OUTPUT_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "output");

const c = {
  dim: (s: string): string => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string): string => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string): string => `\x1b[36m${s}\x1b[0m`,
  green: (s: string): string => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string): string => `\x1b[33m${s}\x1b[0m`,
  magenta: (s: string): string => `\x1b[35m${s}\x1b[0m`,
  red: (s: string): string => `\x1b[31m${s}\x1b[0m`,
};
const out = (line = ""): void => {
  stdout.write(`${line}\n`);
};

interface CliOptions {
  readonly only: string | null;
  readonly showAllPrompts: boolean;
  readonly keep: boolean;
  readonly delayMs: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const only = argv.find((a) => !a.startsWith("--")) ?? null;
  const delayArg = argv.find((a) => a.startsWith("--delay="))?.split("=")[1];
  const delaySec = delayArg ? Number(delayArg) : 0;
  return {
    only,
    showAllPrompts: flags.has("--prompt"),
    keep: flags.has("--keep"),
    delayMs: Number.isFinite(delaySec) && delaySec > 0 ? delaySec * 1000 : 0,
  };
}

// ------------------------------------------------------------------ local image server

const MIME: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

async function startImageServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const name = basename(decodeURIComponent((req.url ?? "/").split("?")[0] ?? ""));
    readFile(join(IMAGES_DIR, name))
      .then((data) => {
        res.writeHead(200, { "content-type": MIME[extname(name).toLowerCase()] ?? "application/octet-stream" });
        res.end(data);
      })
      .catch(() => {
        res.writeHead(404);
        res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

// ------------------------------------------------------------------ printing AI client

function describeItem(item: InputItem): { label: string; lines: string[] } {
  switch (item.type) {
    case "function_call":
      return { label: "function_call", lines: [c.yellow(`${item.name} ${item.arguments}`)] };
    case "function_call_output":
      return { label: "function_call_output", lines: [c.yellow(item.output)] };
    case "message":
      return {
        label: item.role,
        lines: item.content.map((part) => {
          if (part.type !== "input_image") return part.text;
          const match = /^data:([^;]+);base64,(.*)$/.exec(part.image_url);
          const kb = Math.round(((match?.[2]?.length ?? 0) * 3) / 4 / 1024);
          return c.magenta(`[🖼  ảnh ${match?.[1] ?? "?"} ~${kb}KB]`);
        }),
      };
  }
}

/** Wraps the real AI client and prints prompt, tool calls and results for each step. */
class PrintingAiClient implements AiClient {
  public printPromptForNextTurn = true;
  private step = 0;

  public constructor(private readonly inner: AiClient) {}

  public startTurn(printPrompt: boolean): void {
    this.step = 0;
    this.printPromptForNextTurn = printPrompt;
  }

  public async generate(request: AiRequest): Promise<AiResponse> {
    this.step += 1;
    if (this.step === 1 && this.printPromptForNextTurn) this.printPrompt(request);
    if (this.step > 1) this.printToolResults(request.input);

    const started = Date.now();
    const response = await this.inner.generate(request);
    const ms = Date.now() - started;
    out(c.dim(`   ⚙️  bước ${this.step}: ${response.model} · ${ms}ms${response.webSearches > 0 ? ` · 🌐 ${response.webSearches} web search` : ""}`));
    for (const call of response.functionCalls) {
      out(c.yellow(`   🔧 gọi tool ${call.name}(${JSON.stringify(call.args)})`));
    }
    return response;
  }

  private printPrompt(request: AiRequest): void {
    out(c.dim("   ┌─ SYSTEM INSTRUCTION " + "─".repeat(50)));
    for (const line of request.systemInstruction.split("\n")) out(c.dim(`   │ ${line}`));
    out(c.dim("   ├─ INPUT " + "─".repeat(62)));
    for (const item of request.input) {
      const { label, lines } = describeItem(item);
      out(c.dim(`   │ [${label}]`));
      for (const text of lines) {
        for (const line of text.split("\n")) out(`   │   ${line}`);
      }
    }
    out(c.dim("   └" + "─".repeat(70)));
  }

  private printToolResults(input: readonly InputItem[]): void {
    const results: InputItem[] = [];
    for (let i = input.length - 1; i >= 0 && input[i]?.type === "function_call_output"; i -= 1) {
      const item = input[i];
      if (item) results.unshift(item);
    }
    for (const item of results) {
      if (item.type === "function_call_output") out(c.yellow(`   ↩️  kết quả ${item.call_id}: ${item.output}`));
    }
  }
}

// ------------------------------------------------------------------ fake Zalo gateway

class SimulatedGateway implements ZaloGateway {
  public readonly messages: ChatMessage[] = [];
  public replies = 0;
  private readonly sentIds = new Set<string>();

  public constructor(
    public readonly self: Person,
    private readonly directory: GroupDirectory,
    private readonly strangers: ReadonlySet<string> = new Set(),
  ) {}

  public ingest(): ChatMessage {
    throw new Error("ingest() is not used in simulation");
  }

  public async getRecentMessages(_thread: ThreadRef, limit: number, excludeMsgId: string): Promise<ChatMessage[]> {
    return this.messages.filter((m) => m.msgId !== excludeMsgId).slice(-limit);
  }

  public async getMessagesInRange(_thread: ThreadRef, from: number, to: number, excludeMsgId: string): Promise<HistoryRange> {
    const all = this.messages.filter((m) => m.msgId !== excludeMsgId);
    const oldestAvailable = all.reduce<number | null>((min, m) => (min === null || m.timestamp < min ? m.timestamp : min), null);
    return {
      messages: all.filter((m) => m.timestamp >= from && m.timestamp <= to),
      complete: oldestAvailable !== null && oldestAvailable < from,
      oldestAvailable,
    };
  }

  public async getGroupDirectory(): Promise<GroupDirectory> {
    return this.directory;
  }

  /** Members listed in `strangers` of the scenario are not friends; everyone else is. */
  public async isFriend(userId: string): Promise<boolean> {
    return !this.strangers.has(userId);
  }

  public async sendTyping(): Promise<void> {
    // No typing indicator in simulation.
  }

  public wasSentByBot(msgId: string): boolean {
    return this.sentIds.has(msgId);
  }

  /** No Zalo connection in simulation: every keyword resolves to one fake sticker. */
  public async findStickers(keyword: string): Promise<readonly OutgoingSticker[]> {
    const id = 1000 + (Math.abs([...keyword].reduce((h, ch) => h * 31 + (ch.codePointAt(0) ?? 0), 7)) % 1000);
    return [{ id, cateId: 10, type: 1, text: keyword }];
  }

  public async sendSticker(thread: ThreadRef, sticker: OutgoingSticker): Promise<void> {
    this.replies += 1;
    out(`${c.green(c.bold(`🤖 ${this.self.name}:`))} ${c.magenta(`[🙂 sticker "${sticker.text}" id=${sticker.id}]`)}`);
    const msgId = `bot-${Date.now()}-${this.replies}`;
    this.sentIds.add(msgId);
    this.messages.push({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: `[sticker: ${sticker.text}]`,
      imageUrls: [],
      links: [],
      mentions: [],
      quote: null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }

  public async sendImages(thread: ThreadRef, images: readonly OutgoingImage[], caption: string): Promise<void> {
    for (const [index, image] of images.entries()) await this.sendImage(thread, image, index === 0 ? caption : "");
  }

  public async sendImage(thread: ThreadRef, image: OutgoingImage, caption: string): Promise<void> {
    this.replies += 1;
    await mkdir(OUTPUT_DIR, { recursive: true });
    const path = join(OUTPUT_DIR, `${Date.now()}-${image.filename}`);
    await writeFile(path, image.data);
    const size = image.width && image.height ? ` ${image.width}×${image.height}` : "";
    out(`${c.green(c.bold(`🤖 ${this.self.name}:`))} ${c.magenta(`[🖼 ${image.mimeType}${size} ${Math.round(image.data.length / 1024)}KB]`)} ${caption}`);
    out(c.dim(`   ảnh đã lưu: ${path}`));
    const msgId = `bot-${Date.now()}-${this.replies}`;
    this.sentIds.add(msgId);
    this.messages.push({
      msgId,
      cliMsgId: msgId,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: `[ảnh] ${caption}`,
      imageUrls: [],
      links: [],
      mentions: [],
      quote: null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }

  public async sendText(thread: ThreadRef, message: OutgoingMessage, replyTo?: ChatMessage): Promise<void> {
    this.replies += 1;
    out(`${c.green(c.bold(`🤖 ${this.self.name}:`))} ${highlightMentions(message)}`);
    if (replyTo) out(c.dim(`   (quote tin của ${replyTo.senderName})`));
    if (message.mentions.length > 0) {
      out(c.dim(`   mentions: ${message.mentions.map((m) => `${m.uid}@${m.pos}+${m.len}`).join(", ")}`));
    }
    const sentId = `bot-${Date.now()}-${this.replies}`;
    this.sentIds.add(sentId);
    this.messages.push({
      msgId: sentId,
      cliMsgId: `bot-${this.replies}`,
      thread,
      senderId: this.self.id,
      senderName: this.self.name,
      text: message.text,
      imageUrls: [],
      links: [],
      mentions: message.mentions.map((m) => ({ ...m, isAll: m.uid === "-1" })),
      quote: null,
      timestamp: Date.now(),
      isSelf: true,
    });
  }
}

function highlightMentions(message: OutgoingMessage): string {
  let result = "";
  let cursor = 0;
  for (const m of [...message.mentions].sort((a, b) => a.pos - b.pos)) {
    result += message.text.slice(cursor, m.pos) + c.cyan(c.bold(message.text.slice(m.pos, m.pos + m.len)));
    cursor = m.pos + m.len;
  }
  return result + message.text.slice(cursor);
}

const printingNotifier: Notifier = {
  async sendQrImage(): Promise<boolean> {
    return true;
  },
  async sendText(text: string): Promise<boolean> {
    out(c.red(`   📨 [Telegram giả] ${text}`));
    return true;
  },
  async sendThrottled(_key: string, text: string): Promise<boolean> {
    out(c.red(`   📨 [Telegram giả] ${text}`));
    return true;
  },
  async disconnect(): Promise<void> {},
};

// ------------------------------------------------------------------ scenario → messages

let msgCounter = 0;

function imageUrl(img: string, imageBaseUrl: string): string {
  return /^https?:\/\//.test(img) ? img : `${imageBaseUrl}/${encodeURIComponent(img)}`;
}

function quoteFromMessage(original: ChatMessage): MessageQuote {
  return {
    msgId: original.msgId,
    ownerId: original.senderId,
    ownerName: original.senderName,
    text: original.text,
    imageUrls: original.imageUrls,
    links: original.links,
  };
}

function buildQuote(
  input: ScenarioMessage,
  scenario: Scenario,
  byId: ReadonlyMap<string, ChatMessage>,
  gateway: SimulatedGateway,
  imageBaseUrl: string,
): MessageQuote | null {
  if (input.quoteOld) {
    const owner = scenario.members.find((m) => m.id === input.quoteOld?.from);
    return {
      msgId: null,
      ownerId: input.quoteOld.from,
      ownerName: owner?.name ?? input.quoteOld.from,
      text: input.quoteOld.text,
      imageUrls: (input.quoteOld.images ?? []).map((img) => imageUrl(img, imageBaseUrl)),
      links: extractUrls(input.quoteOld.text),
    };
  }
  if (!input.quote) return null;
  if (input.quote === "@bot") {
    const lastBot = [...gateway.messages].reverse().find((m) => m.isSelf);
    if (!lastBot) throw new Error(`Scenario "${scenario.name}": quote "@bot" but the bot has not replied yet`);
    return quoteFromMessage(lastBot);
  }
  const original = byId.get(input.quote);
  if (!original) throw new Error(`Scenario "${scenario.name}": unknown quote id "${input.quote}"`);
  return quoteFromMessage(original);
}

function toChatMessage(
  input: ScenarioMessage,
  scenario: Scenario,
  thread: ThreadRef,
  imageBaseUrl: string,
  timestamp: number,
  quote: MessageQuote | null,
): ChatMessage {
  const sender = scenario.members.find((m) => m.id === input.from);
  if (!sender) throw new Error(`Scenario "${scenario.name}": unknown sender id ${input.from}`);
  const mentions = (input.tags ?? []).map((uid) => {
    const person = scenario.members.find((m) => m.id === uid);
    if (!person) throw new Error(`Scenario "${scenario.name}": unknown tagged id ${uid}`);
    const label = `@${person.name}`;
    const pos = input.text.indexOf(label);
    if (pos < 0) throw new Error(`Scenario "${scenario.name}": text must contain "${label}" to tag ${uid}`);
    return { uid, pos, len: label.length, isAll: false };
  });
  msgCounter += 1;
  return {
    msgId: `sim-${msgCounter}`,
    cliMsgId: `sim-${msgCounter}`,
    thread,
    senderId: sender.id,
    senderName: sender.name,
    text: input.text,
    imageUrls: (input.images ?? []).map((img) => imageUrl(img, imageBaseUrl)),
    links: extractUrls(input.text),
    mentions,
    quote,
    timestamp,
    // A message "from" the bot id simulates the account owner typing by hand.
    isSelf: sender.id === scenario.bot.id,
  };
}

function printUserMessage(message: ChatMessage, prefix: string): void {
  const images = message.imageUrls.map((u) => c.magenta(` [🖼 ${basename(decodeURIComponent(u))}]`)).join("");
  if (message.quote) {
    const q = message.quote;
    const qImages = q.imageUrls.map((u) => ` [🖼 ${basename(decodeURIComponent(u))}]`).join("");
    out(`${prefix}${c.cyan(`┃ ↳ trả lời ${q.ownerName}${q.msgId ? "" : " (tin cũ, chỉ có payload)"}: "${q.text}"${qImages}`)}`);
  }
  const who = message.isSelf ? `🙋 ${message.senderName} (chính chủ tài khoản gõ tay)` : `👤 ${message.senderName}`;
  out(`${prefix}${c.bold(`${who}:`)} ${message.text}${images}`);
}

// ------------------------------------------------------------------ main

async function runScenario(
  scenario: Scenario,
  deps: { ai: PrintingAiClient; memory: MemoryStore; history: HistoryStore; redis: RedisClient; imageSearch: ImageSearch | null },
  config: ReturnType<typeof loadConfig>,
  options: CliOptions,
  imageBaseUrl: string,
): Promise<void> {
  const runId = `sim-${Date.now()}`;
  const thread: ThreadRef = { kind: scenario.threadKind, id: runId };
  const gateway = new SimulatedGateway(
    scenario.bot,
    { groupId: runId, name: scenario.threadName, members: scenario.members },
    new Set(scenario.strangers ?? []),
  );

  out();
  out(c.bold(`════ Kịch bản "${scenario.name}" (${scenario.threadKind === "group" ? "nhóm" : "chat riêng"}: ${scenario.threadName}) ════`));
  out(c.dim(scenario.description));
  out(c.dim(`BOT_TRIGGER=${config.BOT_TRIGGER} · model ${config.CODEX_PRIMARY_MODEL}${config.CODEX_FALLBACK_MODEL ? ` → ${config.CODEX_FALLBACK_MODEL}` : ""} · threadId ${runId}`));
  out();
  out(c.dim("── Lịch sử có sẵn ──"));

  const now = Date.now();
  const byId = new Map<string, ChatMessage>();
  for (const item of scenario.history) {
    const quote = buildQuote(item, scenario, byId, gateway, imageBaseUrl);
    const message = toChatMessage(item, scenario, thread, imageBaseUrl, now - (item.minutesAgo ?? 10) * 60_000, quote);
    if (item.id) byId.set(item.id, message);
    gateway.messages.push(message);
    printUserMessage(message, c.dim("   "));
  }

  const stats = new BotStats();
  const admin = new AdminController({
    zalo: {
      status: () => ({
        state: "connected",
        self: scenario.bot,
        loginMethod: "session",
        connectedSince: Date.now(),
        logins: 1,
        lastClose: null,
      }),
      logout: async () => ({ wasConnected: true, remoteError: null }),
      listFriendRequests: async () => [],
      acceptFriendRequest: async () => {},
      rejectFriendRequest: async () => {},
    },
    redis: deps.redis,
    notifier: printingNotifier,
    stats,
    models: { primary: config.CODEX_PRIMARY_MODEL, fallback: config.CODEX_FALLBACK_MODEL },
    dmFriendsOnly: config.DM_FRIENDS_ONLY,
  });
  const handler = createMessageHandler({
    config,
    ai: deps.ai,
    memory: deps.memory,
    history: deps.history,
    notifier: printingNotifier,
    imageSearch: deps.imageSearch,
    stats,
    admin,
  });

  try {
    for (const [index, turn] of scenario.turns.entries()) {
      if (index > 0 && options.delayMs > 0) await new Promise<void>((r) => setTimeout(r, options.delayMs));
      out();
      out(c.dim(`── Lượt ${index + 1}/${scenario.turns.length} ──`));
      const quote = buildQuote(turn, scenario, byId, gateway, imageBaseUrl);
      const message = toChatMessage(turn, scenario, thread, imageBaseUrl, Date.now(), quote);
      if (turn.id) byId.set(turn.id, message);
      printUserMessage(message, "");
      gateway.messages.push(message);
      deps.ai.startTurn(index === 0 || options.showAllPrompts);

      const repliesBefore = gateway.replies;
      await handler(message, gateway);
      if (gateway.replies === repliesBefore) out(c.dim("   (bot không trả lời: không được tag/gọi tên)"));
    }
  } finally {
    if (!options.keep) await cleanup(deps.redis, thread, scenario.members);
  }
}

async function cleanup(redis: RedisClient, thread: ThreadRef, members: readonly Person[]): Promise<void> {
  const prefix = threadPrefix(thread);
  const keys = [
    `${prefix}:records`,
    `${prefix}:timeline`,
    ...members.map((m) => `${prefix}:user:${m.id}`),
    `zalo:history:${thread.kind}:${thread.id}`,
  ];
  await redis.del(...keys);
  out(c.dim(`   🧹 đã xoá dữ liệu test (${thread.id}) khỏi Redis`));
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      out(c.red(error.message));
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  setLogLevel("warn");

  const selected = scenarios.filter((s) => options.only === null || s.name === options.only);
  if (selected.length === 0) {
    out(c.red(`Không có kịch bản "${options.only ?? ""}". Có: ${scenarios.map((s) => s.name).join(", ")}`));
    process.exitCode = 1;
    return;
  }

  const redis = createRedisClient(config);
  await redis.ping();
  // Port 0: don't collide with a running bot's embedded codex-as-api. Login codes are printed, not sent.
  const codex = config.CODEX_BASE_URL ? null : new EmbeddedCodex({ port: 0, redis, notifier: printingNotifier });
  if (codex) {
    await codex.start();
    await codex.ensureLoggedIn();
  }
  const { server, baseUrl } = await startImageServer();
  const deps = {
    ai: new PrintingAiClient(new CodexClient(config, codex?.baseUrl)),
    memory: new MemoryStore(redis),
    history: new HistoryStore(redis, Math.max(config.HISTORY_LIMIT * 2, 40)),
    redis,
    imageSearch: config.TAVILY_API_KEY
      ? new TavilyImageSearch({
          apiKey: config.TAVILY_API_KEY,
          redis,
          dailyLimit: config.IMAGE_SEARCH_DAILY_LIMIT,
          timeZone: "Asia/Ho_Chi_Minh",
        })
      : null,
  };

  try {
    for (const scenario of selected) await runScenario(scenario, deps, config, options, baseUrl);
  } finally {
    server.close();
    await codex?.stop();
  }
  out();
}

main().catch((error: unknown) => {
  out(c.red(`Simulation failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`));
  process.exitCode = 1;
});
