import { MENTION_ALL_UID, MENTION_TOKEN_REGEX, isMentionAllToken } from "../ai/index.js";
import type { OutgoingMessage, ThreadKind } from "../types/index.js";

/**
 * Converts `<@USER_ID>` tokens produced by the model into Zalo mentions.
 * - group: known ids become `@Name` with a real mention (pos/len); unknown ids become plain names or are removed.
 *   `<@all>` becomes `@All` with Zalo's tag-everyone mention (uid "-1").
 * - user (direct chat): tokens become plain names, no mention metadata; `<@all>` is removed.
 */
export function renderReply(
  rawText: string,
  threadKind: ThreadKind,
  names: ReadonlyMap<string, string>,
): OutgoingMessage {
  const mentions: { uid: string; pos: number; len: number }[] = [];
  let output = "";
  let cursor = 0;

  for (const match of rawText.matchAll(new RegExp(MENTION_TOKEN_REGEX.source, "g"))) {
    const start = match.index;
    const uid = match[1];
    output += rawText.slice(cursor, start);
    cursor = start + match[0].length;
    if (!uid) continue;

    if (isMentionAllToken(uid)) {
      if (threadKind === "group") {
        const label = "@All";
        mentions.push({ uid: MENTION_ALL_UID, pos: output.length, len: label.length });
        output += label;
      }
      continue;
    }

    const name = names.get(uid);
    if (!name) continue;
    if (threadKind === "group") {
      const label = `@${name}`;
      mentions.push({ uid, pos: output.length, len: label.length });
      output += label;
    } else {
      output += name;
    }
  }
  output += rawText.slice(cursor);

  // Trimming the start would shift mention positions, so only trim the end + collapse double spaces safely.
  const leading = output.length - output.trimStart().length;
  const text = output.trim();
  return {
    text,
    mentions: mentions
      .map((m) => ({ ...m, pos: m.pos - leading }))
      .filter((m) => m.pos >= 0 && m.pos + m.len <= text.length),
  };
}
