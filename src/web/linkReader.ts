import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";

const log = childLogger("web.link");

const TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 4;
const MAX_HTML_BYTES = 1_500_000;
const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
const MAX_TEXT_CHARS = 3_000;
const USER_AGENT = "Mozilla/5.0 (compatible; ZaloAssistantBot/1.0; +link-preview)";
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

export type LinkContent =
  | {
      readonly kind: "page";
      readonly url: string;
      readonly finalUrl: string;
      readonly title: string | null;
      readonly description: string | null;
      readonly text: string;
    }
  | {
      readonly kind: "image";
      readonly url: string;
      readonly finalUrl: string;
      readonly mimeType: string;
      readonly base64: string;
    };

export class BlockedUrlError extends Error {
  public constructor(url: string, reason: string) {
    super(`Blocked URL ${url}: ${reason}`);
    this.name = "BlockedUrlError";
  }
}

// ------------------------------------------------------------------ SSRF guard

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inRange(ip: string, cidr: string): boolean {
  const [base, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  if (!base) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/3",
];

/** True for loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return BLOCKED_V4.some((cidr) => inRange(ip, cidr));
  if (version === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    );
  }
  return true;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedUrlError(raw, "invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError(raw, "unsupported protocol");
  if (url.username || url.password) throw new BlockedUrlError(raw, "credentials in URL");
  if (url.port && url.port !== "80" && url.port !== "443") throw new BlockedUrlError(raw, "non-standard port");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new BlockedUrlError(raw, "local hostname");
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new BlockedUrlError(raw, "resolves to a private address");
  }
  return url;
}

// ------------------------------------------------------------------ fetching

/** Fetches a public http(s) URL, re-checking every redirect hop against private/local addresses. */
export async function fetchFollowingRedirects(start: string, signal: AbortSignal): Promise<{ response: Response; finalUrl: string }> {
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const url = await assertPublicUrl(current);
    const response = await fetch(url, {
      redirect: "manual",
      signal,
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,image/*;q=0.9,*/*;q=0.5", "accept-language": "vi,en;q=0.8" },
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, url).toString();
      continue;
    }
    return { response, finalUrl: url.toString() };
  }
  throw new BlockedUrlError(start, "too many redirects");
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return chunks.length > 0 ? Buffer.concat(chunks) : null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// ------------------------------------------------------------------ HTML → text

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match: string, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function metaContent(html: string, key: string): string | null {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, "i"),
  ];
  for (const pattern of patterns) {
    const value = pattern.exec(html)?.[1]?.trim();
    if (value) return decodeEntities(value);
  }
  return null;
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function htmlToText(html: string): string {
  const withoutNoise = html
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|form|aside|header)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  // Article-like pages: the paragraphs carry the content, menus/sidebars do not.
  const paragraphs = Array.from(withoutNoise.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi), (m) => stripTags(m[1] ?? "")).filter(
    (text) => text.length >= 40,
  );
  const paragraphText = paragraphs.join("\n");
  if (paragraphText.length >= 300) return paragraphText;

  const main = /<(article|main)[^>]*>([\s\S]*?)<\/\1>/i.exec(withoutNoise)?.[2] ?? withoutNoise;
  return decodeEntities(
    main
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Fetches a public web page (or image) shared in chat and extracts readable content.
 * Returns `null` when the link cannot be read; never throws.
 */
export async function readLink(url: string): Promise<LinkContent | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const { response, finalUrl } = await fetchFollowingRedirects(url, signal);
    if (!response.ok) {
      await response.body?.cancel();
      log.info({ status: response.status, host: new URL(finalUrl).host }, "Link fetch returned non-OK status");
      return null;
    }
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";

    if (IMAGE_MIME.has(mime)) {
      const body = await readBodyLimited(response, MAX_IMAGE_BYTES);
      if (!body || body.length === 0) return null;
      return { kind: "image", url, finalUrl, mimeType: mime, base64: body.toString("base64") };
    }

    if (!mime.includes("html") && !mime.startsWith("text/")) {
      await response.body?.cancel();
      log.info({ mime, host: new URL(finalUrl).host }, "Unsupported link content type");
      return null;
    }

    const body = await readBodyLimited(response, MAX_HTML_BYTES);
    if (!body) return null;
    const html = new TextDecoder("utf-8").decode(body);
    const title = metaContent(html, "og:title") ?? decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "") ?? null;
    const description = metaContent(html, "og:description") ?? metaContent(html, "description");
    const text = mime.includes("html") ? htmlToText(html) : html.trim();
    return {
      kind: "page",
      url,
      finalUrl,
      title: title && title.length > 0 ? title : null,
      description,
      text: truncate(text, MAX_TEXT_CHARS),
    };
  } catch (error: unknown) {
    const err = toError(error);
    if (err instanceof BlockedUrlError) log.warn({ err: err.message }, "Link blocked");
    else log.info({ err: err.message }, "Link could not be read");
    return null;
  }
}
