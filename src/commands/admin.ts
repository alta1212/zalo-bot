/** Owner-only commands (from the bot's own Zalo account or the admin's Telegram chat). */
export type AdminCommand =
  | { readonly name: "status" | "logout" | "help" | "requests" }
  /**
   * `target`: a Zalo user id, "all", or null when missing. Any other text is kept as-is so the
   * controller can say it is not a valid id.
   */
  | { readonly name: "accept" | "reject"; readonly target: string | null };

const ALIASES: Readonly<Record<string, AdminCommand["name"]>> = {
  status: "status",
  logout: "logout",
  help: "help",
  requests: "requests",
  ketban: "requests",
  loimoi: "requests",
  accept: "accept",
  dongy: "accept",
  reject: "reject",
  tuchoi: "reject",
};

/**
 * Parses `/status`, `/logout`, `/help`, `/requests` (aliases `/ketban`, `/loimoi`),
 * `/accept <id|all>` (alias `/dongy`) and `/reject <id>` (alias `/tuchoi`).
 * The id may also be glued with an underscore (`/accept_123`), which Telegram renders as a
 * tappable command, and a Telegram-style `@botname` suffix is tolerated.
 */
export function parseAdminCommand(text: string): AdminCommand | null {
  const match = /^\/([a-z]+)(?:_([a-z0-9]+))?(?:@\w+)?(?:\s+(.+))?$/i.exec(text.trim());
  if (!match) return null;
  const name = ALIASES[(match[1] ?? "").toLowerCase()];
  const arg = (match[2] ?? match[3] ?? "").trim();

  switch (name) {
    case undefined:
      return null;
    case "accept":
    case "reject":
      return { name, target: arg.length > 0 ? arg.toLowerCase() : null };
    default:
      // Commands without arguments: "/status now" is not a command.
      return arg.length > 0 ? null : { name };
  }
}
