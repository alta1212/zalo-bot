import { MAX_REPLY_STICKERS, type GetStickersArgs } from "../ai/index.js";
import { childLogger } from "../logger/index.js";
import type { JsonObject, OutgoingSticker, ThreadRef } from "../types/index.js";
import type { ZaloGateway } from "../zalo/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("handlers.stickers");

/** Candidates kept from a lookup; one is picked at random so the bot does not repeat itself. */
const MAX_CANDIDATES = 8;

export interface StickerToolContext {
  readonly thread: ThreadRef;
  readonly gateway: ZaloGateway;
}

export interface StickerTool {
  getStickers(args: GetStickersArgs): Promise<JsonObject>;
  /** Stickers picked during this conversation, sent after the text reply (max MAX_REPLY_STICKERS). */
  readonly stickers: readonly OutgoingSticker[];
}

/**
 * get_stickers for one message: looks the keyword up in Zalo's sticker catalogue and keeps the
 * picked sticker until the reply is sent. Lookup failures never break the reply — the model is
 * told the sticker is unavailable and simply answers without one.
 */
export function createStickerTool(ctx: StickerToolContext): StickerTool {
  const stickers: OutgoingSticker[] = [];

  return {
    stickers,

    async getStickers(args: GetStickersArgs): Promise<JsonObject> {
      if (stickers.length >= MAX_REPLY_STICKERS) {
        return { found: 0, error: `Đã chọn đủ ${MAX_REPLY_STICKERS} sticker cho tin nhắn này.` };
      }

      try {
        const found = await ctx.gateway.findStickers(args.keyword);
        if (found.length === 0) {
          log.info({ thread: ctx.thread, keyword: args.keyword }, "No sticker found");
          return { found: 0, message: "Không có sticker nào hợp từ khoá này. Cứ trả lời bình thường, không cần sticker." };
        }

        const candidates = found.slice(0, MAX_CANDIDATES);
        const picked = candidates[Math.floor(Math.random() * candidates.length)];
        if (!picked) return { found: 0, message: "Không có sticker nào hợp từ khoá này." };
        stickers.push(picked);
        log.info({ thread: ctx.thread, keyword: args.keyword, stickerId: picked.id }, "Sticker picked");

        return {
          found: candidates.length,
          sticker: picked.text || args.keyword,
          instruction:
            "Sticker sẽ được hệ thống tự gửi ngay sau câu trả lời. Trả lời bình thường, KHÔNG mô tả sticker và không nhắc tới việc gửi sticker.",
        };
      } catch (error: unknown) {
        log.warn({ err: toError(error), thread: ctx.thread, keyword: args.keyword }, "get_stickers failed");
        return { found: 0, message: "Không lấy được sticker lúc này. Cứ trả lời bình thường, không cần sticker." };
      }
    },
  };
}
