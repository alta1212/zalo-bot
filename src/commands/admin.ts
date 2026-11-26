/** Owner-only commands (from the bot's own Zalo account or the admin's Telegram chat). */
export type AdminCommand = "status" | "logout" | "help";

/** Parses `/status`, `/logout`, `/help` (a Telegram-style `@botname` suffix is tolerated). */
export function parseAdminCommand(text: string): AdminCommand | null {
  const match = /^\/(status|logout|help)(?:@\w+)?$/i.exec(text.trim());
  const name = match?.[1]?.toLowerCase();
  return name === "status" || name === "logout" || name === "help" ? name : null;
}
