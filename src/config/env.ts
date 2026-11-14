import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

const csvList = (value: string): string[] =>
  Array.from(
    new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );

const requiredString = (name: string) =>
  z.string({ error: `${name} is required` }).trim().min(1, `${name} must not be empty`);

const envSchema = z.object({
  TELEGRAM_API_ID: z.coerce.number().int().positive(),
  TELEGRAM_API_HASH: requiredString("TELEGRAM_API_HASH"),
  TELEGRAM_SESSION: requiredString("TELEGRAM_SESSION"),
  TELEGRAM_TARGET_PHONE: requiredString("TELEGRAM_TARGET_PHONE"),

  UPSTASH_REDIS_REST_URL: z.url(),
  UPSTASH_REDIS_REST_TOKEN: requiredString("UPSTASH_REDIS_REST_TOKEN"),

  GEMINI_API_KEYS: requiredString("GEMINI_API_KEYS")
    .transform(csvList)
    .pipe(z.array(z.string()).min(1, "GEMINI_API_KEYS must contain at least one key")),
  GEMINI_PRIMARY_MODEL: requiredString("GEMINI_PRIMARY_MODEL"),
  GEMINI_FALLBACK_MODEL: requiredString("GEMINI_FALLBACK_MODEL"),
  GEMINI_KEY_COOLDOWN_MS: z.coerce.number().int().positive().default(60_000),
  GEMINI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** Thinking level for Gemini 3+ models (higher = slower, more reasoning). Ignored for older models. */
  GEMINI_THINKING_LEVEL: z.enum(["minimal", "low", "medium", "high"]).default("low"),

  /** Tavily API key for the image search tool; image search is disabled when empty. */
  TAVILY_API_KEY: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined)),
  /** Max image searches per day (Asia/Ho_Chi_Minh), counted in Redis, to stay inside the Tavily quota. */
  IMAGE_SEARCH_DAILY_LIMIT: z.coerce.number().int().positive().default(30),

  BOT_TRIGGER: z.enum(["mention", "always"]).default("mention"),
  BOT_NAMES: z.string().default("").transform(csvList),
  HISTORY_LIMIT: z.coerce.number().int().min(1).max(100).default(20),
  GROUP_MEMBERS_CACHE_TTL_SEC: z.coerce.number().int().positive().default(600),
  MAX_CONTEXT_IMAGES: z.coerce.number().int().min(0).max(20).default(6),

  ZALO_QR_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  ZALO_QR_PAUSE_MS: z.coerce.number().int().positive().default(900_000),
  /** Log the raw zca-js payload of every incoming message (for debugging message formats). */
  ZALO_LOG_RAW: z.stringbool().default(false),

  /** Payment QR endpoint for the `/qr <amount>` command; the amount is sent as `?money=`. */
  QR_API_URL: z.url().default("https://nuoitanh.com/qr"),
  /** Endpoint for the `/qr-meme <amount>` command. */
  QR_MEME_API_URL: z.url().default("https://nuoitanh.com/qr-meme"),

  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema>;
export type BotTrigger = AppConfig["BOT_TRIGGER"];

export class ConfigError extends Error {
  public readonly issues: readonly string[];

  public constructor(issues: readonly string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join("\n  - ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/** Parses and validates `process.env`. Throws `ConfigError` listing every problem. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.join(".") || "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new ConfigError(issues);
  }
  if (result.data.GEMINI_PRIMARY_MODEL === result.data.GEMINI_FALLBACK_MODEL) {
    throw new ConfigError(["GEMINI_FALLBACK_MODEL must differ from GEMINI_PRIMARY_MODEL"]);
  }
  return result.data;
}
