import type { BotTrigger } from "../config/index.js";
import type { ChatMessage, Person } from "../types/index.js";
import { normalizeText } from "../utils/index.js";

export interface TriggerOptions {
  readonly mode: BotTrigger;
  readonly bot: Person;
  /** Extra names the bot answers to (accent-insensitive). The Zalo display name is always included. */
  readonly aliases: readonly string[];
}

/**
 * Decides whether the bot should reply.
 * Direct chats: always. Groups: `always`, or with `mention` only when the bot is tagged,
 * called by name, or the message is a reply to the bot.
 */
export function shouldRespond(message: ChatMessage, options: TriggerOptions): boolean {
  if (message.thread.kind === "user") return true;
  if (options.mode === "always") return true;

  if (message.mentions.some((mention) => mention.uid === options.bot.id)) return true;
  if (message.quote?.ownerId === options.bot.id) return true;

  const text = ` ${normalizeText(message.text)} `;
  const names = [options.bot.name, ...options.aliases].map((name) => normalizeText(name).trim()).filter((n) => n.length > 1);
  return names.some((name) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(name)}([^\\p{L}\\p{N}]|$)`, "u").test(text));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
