import type { API } from "zca-js";
import type { OutgoingSticker } from "../types/index.js";
import { childLogger } from "../logger/index.js";
import { normalizeText, toError } from "../utils/index.js";

const log = childLogger("zalo.stickers");

const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_CACHE_SIZE = 200;
/** Sticker ids resolved to details per keyword (zca-js sends one request per id, so keep it small). */
const MAX_LOOKUP_IDS = 6;

interface CacheEntry {
  readonly stickers: readonly OutgoingSticker[];
  readonly expiresAt: number;
}

/**
 * Looks up Zalo stickers by keyword (`getStickers` → `getStickersDetail`).
 * Results are cached in memory with a TTL: the catalogue barely changes and the bot asks
 * for the same handful of emotion keywords ("vui", "buồn", …) over and over.
 */
export class StickerService {
  private readonly cache = new Map<string, CacheEntry>();

  public constructor(
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly cacheSize: number = DEFAULT_CACHE_SIZE,
  ) {}

  /** Stickers matching `keyword`, newest lookup cached. Returns `[]` when nothing matches. */
  public async find(api: API, keyword: string): Promise<readonly OutgoingSticker[]> {
    const key = normalizeText(keyword).trim();
    if (key.length === 0) return [];

    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.stickers;

    const ids = await api.getStickers(keyword);
    const stickers = ids.length === 0 ? [] : await this.resolveDetails(api, ids.slice(0, MAX_LOOKUP_IDS));
    this.remember(key, stickers);
    log.debug({ keyword, ids: ids.length, stickers: stickers.length }, "Sticker lookup");
    return stickers;
  }

  private async resolveDetails(api: API, ids: readonly number[]): Promise<readonly OutgoingSticker[]> {
    try {
      const details = await api.getStickersDetail([...ids]);
      // sendSticker rejects id/type 0, so unusable entries are dropped here (cateId 0 is valid).
      return details
        .filter((detail) => detail.id > 0 && detail.type > 0 && Number.isFinite(detail.cateId))
        .map((detail) => ({ id: detail.id, cateId: detail.cateId, type: detail.type, text: detail.text ?? "" }));
    } catch (error: unknown) {
      log.warn({ err: toError(error), ids: ids.length }, "getStickersDetail failed");
      return [];
    }
  }

  private remember(key: string, stickers: readonly OutgoingSticker[]): void {
    this.cache.delete(key);
    this.cache.set(key, { stickers, expiresAt: Date.now() + this.ttlMs });
    while (this.cache.size > this.cacheSize) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }
}
