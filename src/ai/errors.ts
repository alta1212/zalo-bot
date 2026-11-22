import { z } from "zod";

/** Base class for every error produced by the AI module. */
export abstract class AiError extends Error {
  public abstract readonly kind: AiErrorKind;
}

export type AiErrorKind = "rate_limited" | "transient" | "bad_request" | "auth" | "exhausted" | "unknown";

/** HTTP 429 — the account is out of quota for this model. */
export class RateLimitError extends AiError {
  public readonly kind = "rate_limited" as const;
  public constructor(
    message: string,
    /** Server-suggested wait (from `Retry-After`), if present. */
    public readonly retryDelayMs: number | null,
  ) {
    super(message);
    this.name = "RateLimitError";
  }
}

/** HTTP 5xx, timeouts and network failures — worth retrying. */
export class TransientAiError extends AiError {
  public readonly kind = "transient" as const;
  public constructor(message: string, public readonly status: number | null) {
    super(message);
    this.name = "TransientAiError";
  }
}

/** HTTP 400/404/422 — the request itself is invalid; never retried. */
export class BadRequestError extends AiError {
  public readonly kind = "bad_request" as const;
  public constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

/** HTTP 401/403 — credentials rejected (e.g. the Codex login expired). */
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
  readonly reason: AiErrorKind | "cooldown";
}

/** Both the primary and the fallback model are rate limited / unavailable. */
export class AllModelsExhaustedError extends AiError {
  public readonly kind = "exhausted" as const;
  public constructor(public readonly models: readonly string[], public readonly attempts: readonly ExhaustedAttempt[]) {
    super(`All Codex models are unavailable: ${models.join(", ")}`);
    this.name = "AllModelsExhaustedError";
  }
}

const apiErrorBodySchema = z.object({
  error: z.union([
    z.string(),
    z.looseObject({ message: z.string().optional(), type: z.string().optional(), code: z.unknown().optional() }),
  ]),
});

function extractMessage(raw: string): string {
  try {
    const parsed = apiErrorBodySchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      const { error } = parsed.data;
      const message = typeof error === "string" ? error : error.message;
      if (message) return message;
    }
  } catch {
    // not JSON
  }
  return raw.slice(0, 500) || "(empty body)";
}

/** Parses a `Retry-After` header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** Maps a non-2xx HTTP response from the Chat Completions endpoint to a typed `AiError`. */
export function errorFromResponse(status: number, body: string, retryAfter: string | null): AiError {
  const message = `HTTP ${status}: ${extractMessage(body)}`;
  if (status === 429) return new RateLimitError(message, parseRetryAfterMs(retryAfter));
  if (status === 401 || status === 403) return new AuthError(message, status);
  if (status === 400 || status === 404 || status === 422) return new BadRequestError(message);
  if (status === 408 || status >= 500) return new TransientAiError(message, status);
  return new UnknownAiError(message, status);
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

/** Maps any thrown value to a typed `AiError`. */
export function classifyAiError(error: unknown): AiError {
  if (error instanceof AiError) return error;
  if (error instanceof Error) {
    if (isNetworkOrTimeoutError(error)) return new TransientAiError(error.message, null);
    return new UnknownAiError(error.message, null);
  }
  return new UnknownAiError(String(error), null);
}
