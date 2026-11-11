import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("zalo.media");

const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const SUPPORTED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

export interface DownloadedImage {
  readonly mimeType: string;
  readonly base64: string;
}

function guessMimeFromUrl(url: string): string | null {
  const path = url.split("?")[0]?.toLowerCase() ?? "";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  return null;
}

/**
 * Downloads an image from Zalo's CDN and returns it as base64 for inline model input.
 * Returns `null` (and logs) when the image cannot be used; never throws.
 */
export async function downloadImage(url: string): Promise<DownloadedImage | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
      log.warn({ status: response.status }, "Image download failed");
      return null;
    }
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (declaredLength > MAX_IMAGE_BYTES) {
      log.warn({ declaredLength }, "Image too large, skipping");
      return null;
    }
    const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const mimeType = SUPPORTED_MIME.has(headerMime) ? headerMime : guessMimeFromUrl(url) ?? "image/jpeg";
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) {
      log.warn({ size: buffer.length }, "Image too large, skipping");
      return null;
    }
    return { mimeType, base64: buffer.toString("base64") };
  } catch (error: unknown) {
    log.warn({ err: toError(error) }, "Image download error");
    return null;
  }
}
