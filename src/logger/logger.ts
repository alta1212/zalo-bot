import { pino, type Logger, type LevelWithSilent } from "pino";

export type { Logger };

// Pretty output only for an interactive terminal outside production; JSON otherwise (Docker/Northflank).
const isPretty = process.env["NODE_ENV"] !== "production" && process.stdout.isTTY === true;

/** Root structured logger. Level is adjusted after config is loaded via `setLogLevel`. */
export const logger: Logger = pino({
  level: "info",
  base: { service: "zalo-bot" },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ["apiKey", "*.apiKey", "token", "*.token", "cookie", "*.cookie", "credentials"],
    censor: "[redacted]",
  },
  ...(isPretty
    ? { transport: { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss" } } }
    : {}),
});

export function setLogLevel(level: LevelWithSilent): void {
  logger.level = level;
}

export function childLogger(module: string): Logger {
  return logger.child({ module });
}
