import { ApiError } from "@google/genai";
import { z } from "zod";

/** Base class for every error produced by the AI module. */
export abstract class AiError extends Error {
  public abstract readonly kind: AiErrorKind;
}

export type AiErrorKind = "rate_limited" | "transient" | "bad_request" | "auth" | "exhausted" | "unknown";

/** HTTP 429 — the key is out of quota for this model. */
export class RateLimitError extends AiError {
  public readonly kind = "rate_limited" as const;
  public constructor(
    message: string,
    /** Server-suggested wait (from `RetryInfo.retryDelay`), if present. */
    public readonly retryDelayMs: number | null,
  ) {
    super(message);
    this.name = "RateLimitError";
  }
}

/** HTTP 500/503, timeouts and network failures — worth retrying on the same key. */
export class TransientAiError extends AiError {
  public readonly kind = "transient" as const;
  public constructor(message: string, public readonly status: number | null) {
    super(message);
    this.name = "TransientAiError";
  }
}

/** HTTP 400 — the request itself is invalid; never retried. */
export class BadRequestError extends AiError {
  public readonly kind = "bad_request" as const;
  public constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

/** HTTP 401/403 — key is invalid or blocked; it is removed from the pool until restart. */
export class AuthError extends AiError {
  public readonly kind = "auth" as const;
  public constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "AuthError";
  }
}

/** Any other API failure that does not fit the categories above. */
export class UnknownAiError extends AiError {
  public readonly kind = "unknown" as const;
  public constructor(message: string, public readonly status: number | null) {
    super(message);
    this.name = "UnknownAiError";
  }
}

export interface ExhaustedAttempt {
  readonly model: string;
  readonly keyMask: string;
  readonly reason: AiErrorKind | "cooldown" | "disabled";
}

/** Every key for both the primary and the fallback model is rate limited / unavailable. */
export class AllKeysExhaustedError extends AiError {
  public readonly kind = "exhausted" as const;
  public constructor(public readonly models: readonly string[], public readonly attempts: readonly ExhaustedAttempt[]) {
    super(`All Gemini API keys are exhausted for models: ${models.join(", ")}`);
    this.name = "AllKeysExhaustedError";
  }
}

const apiErrorBodySchema = z.object({
  error: z.object({
    code: z.number().optional(),
    message: z.string().optional(),
    status: z.string().optional(),
    details: z
      .array(z.looseObject({ "@type": z.string().optional(), retryDelay: z.string().optional() }))
      .optional(),
  }),
});

/** Parses durations like "34s", "1.5s", "250ms" into milliseconds. */
export function parseDurationMs(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim());
  if (!match?.[1] || !match[2]) return null;
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount)) return null;
  return Math.ceil(match[2] === "ms" ? amount : amount * 1000);
}

interface ParsedApiError {
  readonly message: string;
  readonly retryDelayMs: number | null;
}

function parseApiErrorMessage(raw: string): ParsedApiError {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { message: raw, retryDelayMs: null };
  }
  const parsed = apiErrorBodySchema.safeParse(body);
  if (!parsed.success) return { message: raw, retryDelayMs: null };

  let retryDelayMs: number | null = null;
  for (const detail of parsed.data.error.details ?? []) {
    if (detail.retryDelay) {
      retryDelayMs = parseDurationMs(detail.retryDelay);
      if (retryDelayMs !== null) break;
    }
  }
  return { message: parsed.data.error.message ?? raw, retryDelayMs };
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const errorWithCodeSchema = z.object({ code: z.string() });

function isNetworkOrTimeoutError(error: Error): boolean {
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) return true;
  const candidates: unknown[] = [error, error.cause];
  for (const candidate of candidates) {
    const parsed = errorWithCodeSchema.safeParse(candidate);
    if (parsed.success && NETWORK_ERROR_CODES.has(parsed.data.code)) return true;
  }
  return /timed? ?out|aborted/i.test(error.message);
}

/** Maps any error thrown by the Gemini SDK to a typed `AiError`. */
export function classifyGeminiError(error: unknown): AiError {
  if (error instanceof AiError) return error;

  if (error instanceof ApiError) {
    const { message, retryDelayMs } = parseApiErrorMessage(error.message);
    const status = error.status;
    if (status === 429) return new RateLimitError(message, retryDelayMs);
    if (status === 401 || status === 403) return new AuthError(message, status);
    if (status === 400) return new BadRequestError(message);
    if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) {
      return new TransientAiError(message, status);
    }
    return new UnknownAiError(message, status);
  }

  if (error instanceof Error) {
    if (isNetworkOrTimeoutError(error)) return new TransientAiError(error.message, null);
    return new UnknownAiError(error.message, null);
  }
  return new UnknownAiError(String(error), null);
}
