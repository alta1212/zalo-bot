import type { PromptImage, PromptLink, PromptMessage } from "../ai/index.js";
import type { ChatMessage, MessageQuote } from "../types/index.js";
import { readLink } from "../web/index.js";
import { downloadImage } from "../zalo/index.js";

const MAX_LINKS_PER_MESSAGE = 3;

/**
 * Returns the quote of `message`, upgraded to the full original message when it is found in
 * `history` (more reliable text, every image and link). Falls back to the quote payload.
 */
export function resolveQuote(message: ChatMessage, history: readonly ChatMessage[]): MessageQuote | null {
  const quote = message.quote;
  if (!quote) return null;
  const original = quote.msgId ? history.find((m) => m.msgId === quote.msgId) : undefined;
  if (!original) return quote;
  return {
    msgId: original.msgId,
    ownerId: original.senderId,
    ownerName: original.senderName,
    text: original.text || quote.text,
    imageUrls: original.imageUrls.length > 0 ? original.imageUrls : quote.imageUrls,
    links: Array.from(new Set([...original.links, ...quote.links])),
  };
}

export interface PromptInputs {
  readonly history: PromptMessage[];
  readonly current: PromptMessage;
}

/**
 * Downloads images and reads links for the prompt. Image budget priority:
 *   1. images of the message being answered, 2. images of the quoted message,
 *   3. history images, newest first (skipping ones already shown with the quote).
 */
export async function buildPromptInputs(
  history: readonly ChatMessage[],
  message: ChatMessage,
  quote: MessageQuote | null,
  maxImages: number,
): Promise<PromptInputs> {
  type Slot = { readonly owner: "current" | "quote" | number; readonly url: string };
  const slots: Slot[] = [];
  const used = new Set<string>();
  const take = (owner: Slot["owner"], urls: readonly string[]): void => {
    for (const url of urls) {
      if (slots.length >= maxImages || used.has(url)) continue;
      used.add(url);
      slots.push({ owner, url });
    }
  };

  take("current", message.imageUrls);
  if (quote) take("quote", quote.imageUrls);
  for (let i = history.length - 1; i >= 0 && slots.length < maxImages; i -= 1) {
    const past = history[i];
    if (past && !past.isSelf) take(i, past.imageUrls);
  }

  const linkUrls = Array.from(new Set([...message.links, ...(quote?.links ?? [])])).slice(0, MAX_LINKS_PER_MESSAGE);

  const [downloaded, linkResults] = await Promise.all([
    Promise.all(slots.map(async (slot) => ({ owner: slot.owner, image: await downloadImage(slot.url) }))),
    Promise.all(linkUrls.map(async (url) => ({ url, content: await readLink(url) }))),
  ]);

  const byOwner = new Map<Slot["owner"], PromptImage[]>();
  for (const item of downloaded) {
    if (!item.image) continue;
    const list = byOwner.get(item.owner) ?? [];
    list.push(item.image);
    byOwner.set(item.owner, list);
  }

  const currentImages = [...(byOwner.get("current") ?? [])];
  const links: PromptLink[] = [];
  for (const { url, content } of linkResults) {
    if (content?.kind === "image") {
      // A link straight to an image: show the image itself.
      currentImages.push({ mimeType: content.mimeType, base64: content.base64 });
      links.push({ url, title: "(ảnh)", description: "Link này là một ảnh, đã đính kèm ở trên.", text: null });
    } else if (content?.kind === "page") {
      links.push({ url, title: content.title, description: content.description, text: content.text || null });
    } else {
      links.push({ url, title: null, description: null, text: null });
    }
  }

  return {
    history: history.map((m, index) => ({ message: m, images: byOwner.get(index) ?? [] })),
    current: {
      message,
      images: currentImages,
      quoted: quote ? { quote, images: byOwner.get("quote") ?? [] } : null,
      links,
    },
  };
}
