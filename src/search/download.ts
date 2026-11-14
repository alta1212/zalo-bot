import { childLogger } from "../logger/index.js";
import type { OutgoingImage } from "../types/index.js";
import { toError } from "../utils/index.js";
import { fetchFollowingRedirects } from "../web/index.js";

const log = childLogger("search.download");

const DOWNLOAD_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 2 * 1024;

type ImageFormat = { readonly mimeType: string; readonly ext: "jpg" | "png" | "webp" };

/** Detects the real format from magic bytes (servers often lie in content-type). */
function sniffImage(data: Buffer): ImageFormat | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", ext: "webp" };
  }
  return null;
}

async function readLimited(response: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function downloadOne(url: string, index: number): Promise<OutgoingImage | null> {
  try {
    const { response } = await fetchFollowingRedirects(url, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS));
    if (!response.ok) {
      await response.body?.cancel();
      log.debug({ url, status: response.status }, "Search image download failed");
      return null;
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_IMAGE_BYTES) {
      await response.body?.cancel();
      return null;
    }
    const data = await readLimited(response, MAX_IMAGE_BYTES);
    if (!data || data.length < MIN_IMAGE_BYTES) return null;
    const format = sniffImage(data);
    if (!format) return null;
    return { data, mimeType: format.mimeType, filename: `search-${Date.now()}-${index}.${format.ext}` };
  } catch (error: unknown) {
    log.debug({ url, err: toError(error) }, "Search image download error");
    return null;
  }
}

/**
 * Downloads search result images in parallel and keeps the first `max` valid ones (in result order).
 * Broken links, non-images (HTML error pages, GIF/SVG) and oversized files are skipped. Never throws.
 */
export async function downloadSearchImages(urls: readonly string[], max: number): Promise<OutgoingImage[]> {
  const results = await Promise.all(urls.map((url, index) => downloadOne(url, index)));
  const images = results.filter((image): image is OutgoingImage => image !== null).slice(0, max);
  log.info({ candidates: urls.length, valid: results.filter(Boolean).length, kept: images.length }, "Search images downloaded");
  return images;
}
