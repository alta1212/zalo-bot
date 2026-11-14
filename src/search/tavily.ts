import { z } from "zod";
import { childLogger } from "../logger/index.js";
import type { RedisClient } from "../redis/index.js";

const log = childLogger("search.tavily");

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const REQUEST_TIMEOUT_MS = 15_000;
const COUNTER_TTL_SEC = 2 * 24 * 60 * 60;

const tavilyImageSchema = z.union([z.string(), z.looseObject({ url: z.string() })]);
const tavilyResponseSchema = z.looseObject({
  images: z.array(tavilyImageSchema).nullish(),
});

export class ImageSearchError extends Error {
  public constructor(
    message: string,
    public readonly status: number | null,
  ) {
    super(message);
    this.name = "ImageSearchError";
  }
}

export type ImageSearchResult =
  | { readonly kind: "ok"; readonly urls: readonly string[] }
  | { readonly kind: "limit_reached"; readonly limit: number };

export interface ImageSearch {
  /** Image URLs for `query` (most relevant first). Counts toward the daily limit. */
  search(query: string): Promise<ImageSearchResult>;
}

export interface TavilyImageSearchOptions {
  readonly apiKey: string;
  readonly redis: RedisClient;
  readonly dailyLimit: number;
  readonly timeZone: string;
}

/** Image search through Tavily's `/search` endpoint (`include_images`), with a Redis daily quota. */
export class TavilyImageSearch implements ImageSearch {
  public constructor(private readonly options: TavilyImageSearchOptions) {}

  public async search(query: string): Promise<ImageSearchResult> {
    const used = await this.consumeQuota();
    if (used > this.options.dailyLimit) {
      log.warn({ used, limit: this.options.dailyLimit }, "Daily image search limit reached");
      return { kind: "limit_reached", limit: this.options.dailyLimit };
    }

    let response: Response;
    try {
      response = await fetch(TAVILY_SEARCH_URL, {
        method: "POST",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { "content-type": "application/json", authorization: `Bearer ${this.options.apiKey}` },
        body: JSON.stringify({ query, search_depth: "basic", include_images: true, max_results: 1 }),
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ImageSearchError(`Tavily request failed: ${reason}`, null);
    }

    if (!response.ok) {
      const body = (await response.text().catch(() => "")).slice(0, 300);
      throw new ImageSearchError(`Tavily HTTP ${response.status}: ${body}`, response.status);
    }

    const raw: unknown = await response.json().catch(() => null);
    const parsed = tavilyResponseSchema.safeParse(raw);
    if (!parsed.success) throw new ImageSearchError("Tavily returned an unexpected response", response.status);

    const urls = Array.from(
      new Set((parsed.data.images ?? []).map((image) => (typeof image === "string" ? image : image.url))),
    );
    log.info({ query, images: urls.length, used, limit: this.options.dailyLimit }, "Tavily image search done");
    return { kind: "ok", urls };
  }

  /** Increments today's counter and returns the new value. */
  private async consumeQuota(): Promise<number> {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: this.options.timeZone }).format(new Date());
    const key = `imgsearch:count:${day}`;
    const used = await this.options.redis.incr(key);
    if (used === 1) await this.options.redis.expire(key, COUNTER_TTL_SEC);
    return used;
  }
}
