import { AdminController, BotStats } from "./admin/index.js";
import { CodexClient } from "./ai/index.js";
import { parseAdminCommand } from "./commands/index.js";
import { EmbeddedCodex } from "./codex/embedded.js";
import { ConfigError, loadConfig, type AppConfig } from "./config/index.js";
import { createMessageHandler } from "./handlers/index.js";
import { logger, setLogLevel } from "./logger/index.js";
import { MemoryStore } from "./rag/index.js";
import { createRedisClient } from "./redis/index.js";
import { TavilyImageSearch } from "./search/index.js";
import { TelegramNotifier } from "./telegram/index.js";
import { toError } from "./utils/index.js";
import {
  GroupMemberService,
  HistoryStore,
  SessionStore,
  StickerService,
  ZaloConnection,
  type IncomingMessageHandler,
} from "./zalo/index.js";

function loadConfigOrExit(): AppConfig {
  try {
    return loadConfig();
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      logger.fatal({ issues: error.issues }, "Invalid configuration — check your environment variables");
    } else {
      logger.fatal({ err: toError(error) }, "Failed to load configuration");
    }
    // Give the (async) log transport a moment to flush before exiting.
    setTimeout(() => process.exit(1), 200);
    throw error;
  }
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  setLogLevel(config.LOG_LEVEL);

  const redis = createRedisClient(config);
  await redis.ping();
  logger.info("Connected to Upstash Redis");

  const notifier = new TelegramNotifier(config);
  // No external server configured → run codex-as-api inside this process and log in via Telegram.
  const codex = config.CODEX_BASE_URL ? null : new EmbeddedCodex({ port: config.CODEX_PORT, redis, notifier });
  if (codex) {
    await codex.start();
    await codex.ensureLoggedIn();
    codex.startWatching();
    await codex.checkModels(
      config.CODEX_FALLBACK_MODEL ? [config.CODEX_PRIMARY_MODEL, config.CODEX_FALLBACK_MODEL] : [config.CODEX_PRIMARY_MODEL],
    );
  }
  const ai = new CodexClient(config, codex?.baseUrl);
  const memory = new MemoryStore(redis);
  // Keep a little more than HISTORY_LIMIT so the context is still full after filtering.
  const history = new HistoryStore(redis, Math.max(config.HISTORY_LIMIT * 2, 40));
  const members = new GroupMemberService(redis, config.GROUP_MEMBERS_CACHE_TTL_SEC);
  const sessionStore = new SessionStore(redis);
  const stickers = new StickerService();
  const imageSearch = config.TAVILY_API_KEY
    ? new TavilyImageSearch({
        apiKey: config.TAVILY_API_KEY,
        redis,
        dailyLimit: config.IMAGE_SEARCH_DAILY_LIMIT,
        timeZone: "Asia/Ho_Chi_Minh",
      })
    : null;
  logger.info({ enabled: imageSearch !== null, dailyLimit: config.IMAGE_SEARCH_DAILY_LIMIT }, "Image search");

  const stats = new BotStats();
  // The handler needs the admin controller, which needs the connection: bind the handler late.
  let handleMessage: IncomingMessageHandler | null = null;
  let admin: AdminController | null = null;
  const connection = new ZaloConnection({
    sessionStore,
    history,
    members,
    stickers,
    notifier,
    qrMaxAttempts: config.ZALO_QR_MAX_ATTEMPTS,
    qrPauseMs: config.ZALO_QR_PAUSE_MS,
    logRawMessages: config.ZALO_LOG_RAW,
    onMessage: (message, gateway) => (handleMessage ? handleMessage(message, gateway) : Promise.resolve()),
    onFriendRequest: (request) => (admin ? admin.notifyFriendRequest(request) : Promise.resolve()),
  });
  admin = new AdminController({
    zalo: connection,
    redis,
    notifier,
    stats,
    models: { primary: config.CODEX_PRIMARY_MODEL, fallback: config.CODEX_FALLBACK_MODEL },
    dmFriendsOnly: config.DM_FRIENDS_ONLY,
  });
  const adminController = admin;
  handleMessage = createMessageHandler({ config, ai, memory, history, notifier, imageSearch, stats, admin: adminController });

  try {
    await notifier.listenForCommands(async (text) => {
      const command = parseAdminCommand(text);
      if (command) await adminController.run(command, "telegram");
    });
  } catch (error: unknown) {
    // Not fatal: the same commands still work from the bot's own Zalo account.
    logger.error({ err: toError(error) }, "Failed to start Telegram command listener");
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down");
    connection.stop();
    void codex?.stop();
    void notifier.disconnect().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.on("unhandledRejection", (reason: unknown) => {
    logger.error({ err: toError(reason) }, "Unhandled promise rejection");
  });
  process.on("uncaughtException", (error: Error) => {
    logger.fatal({ err: error }, "Uncaught exception, exiting so the platform can restart the service");
    void notifier
      .sendText(`💥 Zalo bot crash: ${error.message}`)
      .finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 5_000).unref();
  });

  logger.info(
    {
      trigger: config.BOT_TRIGGER,
      historyLimit: config.HISTORY_LIMIT,
      stickers: config.BOT_STICKERS,
      dmFriendsOnly: config.DM_FRIENDS_ONLY,
    },
    "Zalo bot starting",
  );
  await connection.run();
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) return; // already logged; exit scheduled
  logger.fatal({ err: toError(error) }, "Fatal startup error");
  setTimeout(() => process.exit(1), 200);
});
