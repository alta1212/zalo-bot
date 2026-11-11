import type { ChatMessage, OutgoingImage } from "../types/index.js";

const MAX_AMOUNT = 1_000_000_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** `/qr` → standard payment QR, `/qr-meme` → meme-styled QR. */
export type QrVariant = "standard" | "meme";

export type QrCommand =
  | { readonly kind: "ok"; readonly variant: QrVariant; readonly amount: number }
  /** The message is a `/qr` or `/qr-meme` command but the amount is missing or invalid. */
  | { readonly kind: "invalid"; readonly variant: QrVariant; readonly input: string };

export const QR_USAGE = "Cú pháp: /qr <số tiền> hoặc /qr-meme <số tiền>. Ví dụ: /qr 10000, /qr 50k, /qr-meme 1.5tr";

/** Removes mention spans (e.g. "@Bot ") so the command can be found at the start of the text. */
function stripMentions(message: ChatMessage): string {
  let text = message.text;
  for (const mention of [...message.mentions].sort((a, b) => b.pos - a.pos)) {
    if (mention.pos >= 0 && mention.pos + mention.len <= text.length) {
      text = text.slice(0, mention.pos) + text.slice(mention.pos + mention.len);
    }
  }
  return text.trim();
}

/**
 * Parses amounts like "10000", "10.000", "10,000", "50k", "1.5tr", "2m". Returns null when invalid.
 * With a k/tr/m suffix "." or "," is a decimal point; without one they are thousands separators.
 */
export function parseAmount(raw: string): number | null {
  const input = raw.trim().toLowerCase().replace(/\s+/g, "").replace(/(đ|d|vnd|vnđ)$/, "");
  const match = /^(\d+(?:[.,]\d+)*)(k|tr|m)?$/.exec(input);
  if (!match?.[1]) return null;
  const [, numberPart, unit] = match;
  let value: number;
  if (unit) {
    value = Number(numberPart.replace(",", ".")) * (unit === "k" ? 1_000 : 1_000_000);
  } else {
    if (/[.,]/.test(numberPart) && !/^\d{1,3}([.,]\d{3})+$/.test(numberPart)) return null;
    value = Number(numberPart.replace(/[.,]/g, ""));
  }
  if (!Number.isFinite(value)) return null;
  const amount = Math.round(value);
  return amount >= 1 && amount <= MAX_AMOUNT ? amount : null;
}

/** Returns the `/qr` or `/qr-meme` command in `message` (after any mentions), or null if it is not one. */
export function parseQrCommand(message: ChatMessage): QrCommand | null {
  const match = /^\/(qr|qr-meme)(?:\s+(.*))?$/is.exec(stripMentions(message));
  if (!match) return null;
  const variant: QrVariant = match[1]?.toLowerCase() === "qr-meme" ? "meme" : "standard";
  const argument = (match[2] ?? "").trim();
  const amount = parseAmount(argument);
  return amount === null ? { kind: "invalid", variant, input: argument } : { kind: "ok", variant, amount };
}

export function formatVnd(amount: number): string {
  return `${new Intl.NumberFormat("vi-VN").format(amount)}đ`;
}

function pngSize(data: Buffer): { width: number; height: number } | null {
  const isPng = data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString("ascii", 12, 16) === "IHDR";
  return isPng ? { width: data.readUInt32BE(16), height: data.readUInt32BE(20) } : null;
}

export class QrFetchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "QrFetchError";
  }
}

const RETRY_DELAY_MS = 1_000;

/**
 * Downloads the QR image for `amount` from `apiUrl?money=<amount>`.
 * Retries once: the first request after the endpoint has been idle occasionally fails.
 */
export async function fetchQrImage(apiUrl: string, amount: number): Promise<OutgoingImage> {
  try {
    return await fetchQrImageOnce(apiUrl, amount);
  } catch {
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return fetchQrImageOnce(apiUrl, amount);
  }
}

async function fetchQrImageOnce(apiUrl: string, amount: number): Promise<OutgoingImage> {
  const url = new URL(apiUrl);
  url.searchParams.set("money", String(amount));

  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new QrFetchError(`QR API returned HTTP ${response.status}`);
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : null;
  if (!extension) throw new QrFetchError(`QR API returned unsupported content-type "${mimeType}"`);

  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw new QrFetchError(`QR image has invalid size ${data.length}`);

  const size = extension === "png" ? pngSize(data) : null;
  return {
    data,
    mimeType,
    filename: `qr-${amount}.${extension}`,
    ...(size ? { width: size.width, height: size.height } : {}),
  };
}
