import { MAX_SEARCH_IMAGES, type SearchImagesArgs } from "../ai/index.js";
import { childLogger } from "../logger/index.js";
import { downloadSearchImages, type ImageSearch } from "../search/index.js";
import type { Notifier } from "../telegram/index.js";
import type { JsonObject, OutgoingImage, ThreadRef } from "../types/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("handlers.images");

const ALERT_INTERVAL_MS = 10 * 60_000;
const LIMIT_ALERT_INTERVAL_MS = 6 * 60 * 60_000;
/** Candidates downloaded per wanted image: some result links are dead or not real images. */
const CANDIDATES_PER_IMAGE = 2;

export interface ImageToolContext {
  readonly thread: ThreadRef;
  /** `null` when image search is not configured (no TAVILY_API_KEY). */
  readonly imageSearch: ImageSearch | null;
  readonly notifier: Notifier;
}

export interface ImageTool {
  searchImages(args: SearchImagesArgs): Promise<JsonObject>;
  /** Images found during this conversation, to send after the text reply (max MAX_SEARCH_IMAGES). */
  readonly images: readonly OutgoingImage[];
}

/** search_images for one message: finds + downloads images and keeps them until the reply is sent. */
export function createImageTool(ctx: ImageToolContext): ImageTool {
  const images: OutgoingImage[] = [];

  return {
    images,

    async searchImages(args: SearchImagesArgs): Promise<JsonObject> {
      if (!ctx.imageSearch) return { found: 0, error: "Tính năng tìm ảnh chưa được bật." };

      const wanted = Math.min(args.count, MAX_SEARCH_IMAGES - images.length);
      if (wanted <= 0) return { found: 0, error: `Đã có đủ ${MAX_SEARCH_IMAGES} ảnh cho tin nhắn này.` };

      try {
        const result = await ctx.imageSearch.search(args.query);
        if (result.kind === "limit_reached") {
          await ctx.notifier.sendThrottled(
            "image-search-limit",
            `⚠️ Tìm ảnh đã hết lượt hôm nay (${result.limit} lượt/ngày, IMAGE_SEARCH_DAILY_LIMIT).`,
            LIMIT_ALERT_INTERVAL_MS,
          );
          return { found: 0, error: "Hôm nay đã hết lượt tìm ảnh, hãy báo người dùng thử lại vào ngày mai." };
        }

        const candidates = result.urls.slice(0, wanted * CANDIDATES_PER_IMAGE + 2);
        const downloaded = await downloadSearchImages(candidates, wanted);
        images.push(...downloaded);
        log.info({ thread: ctx.thread, query: args.query, wanted, sent: downloaded.length }, "search_images done");

        if (downloaded.length === 0) {
          return { found: 0, message: "Không tìm được ảnh phù hợp (hoặc không tải được). Hãy báo người dùng." };
        }
        return {
          found: downloaded.length,
          instruction:
            "Ảnh sẽ được hệ thống tự gửi ngay sau câu trả lời. Trả lời thật ngắn để giới thiệu ảnh; không chèn link, không mô tả chi tiết ảnh.",
        };
      } catch (error: unknown) {
        const err = toError(error);
        log.error({ err, thread: ctx.thread, query: args.query }, "search_images failed");
        await ctx.notifier.sendThrottled("image-search-error", `❗ Tìm ảnh (Tavily) bị lỗi: ${err.message}`, ALERT_INTERVAL_MS);
        return { found: 0, error: "Dịch vụ tìm ảnh đang lỗi, hãy báo người dùng thử lại sau." };
      }
    },
  };
}
