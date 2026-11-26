import type { ChatMessage } from "../types/index.js";

/** Removes mention spans (e.g. "@Bot ") so a command can be found at the start of the text. */
export function stripMentions(message: ChatMessage): string {
  let text = message.text;
  for (const mention of [...message.mentions].sort((a, b) => b.pos - a.pos)) {
    if (mention.pos >= 0 && mention.pos + mention.len <= text.length) {
      text = text.slice(0, mention.pos) + text.slice(mention.pos + mention.len);
    }
  }
  return text.trim();
}
