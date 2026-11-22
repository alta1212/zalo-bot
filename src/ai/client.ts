import { z } from "zod";
import type { AppConfig } from "../config/index.js";
import { childLogger } from "../logger/index.js";
import { sleep } from "../utils/index.js";
import {
  AllModelsExhaustedError,
  BadRequestError,
  RateLimitError,
  classifyAiError,
  errorFromResponse,
  type AiError,
  type ExhaustedAttempt,
} from "./errors.js";
import type { FunctionCallItem, InputItem, ToolDeclaration } from "./messages.js";

const log = childLogger("ai");

/** Delays between retries of a transient error on the same model. */
const TRANSIENT_BACKOFF_MS: readonly number[] = [500, 1500];

export interface AiFunctionCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface AiRequest {
  readonly systemInstruction: string;
  readonly input: readonly InputItem[];
  readonly tools: readonly ToolDeclaration[];
  /** Offer Codex's hosted `web_search` tool (run server-side by OpenAI). */
  readonly webSearch: boolean;
}

export interface AiResponse {
  readonly text: string;
  readonly functionCalls: readonly AiFunctionCall[];
  /** Items to append to `input` for the next function-calling step (assistant text + function calls). */
  readonly outputItems: readonly InputItem[];
  /** Number of hosted web searches the model ran in this step. */
  readonly webSearches: number;
  readonly model: string;
}

export interface AiClient {
  generate(request: AiRequest): Promise<AiResponse>;
}

export type CodexClientConfig = Pick<
  AppConfig,
  | "CODEX_BASE_URL"
  | "CODEX_API_KEY"
  | "CODEX_PRIMARY_MODEL"
  | "CODEX_FALLBACK_MODEL"
  | "CODEX_COOLDOWN_MS"
  | "CODEX_REQUEST_TIMEOUT_MS"
  | "CODEX_REASONING_EFFORT"
  | "CODEX_WEB_SEARCH"
>;

const outputItemSchema = z.union([
  z.object({
    type: z.literal("message"),
    role: z.string().optional(),
    content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).default([]),
  }),
  z.object({
    type: z.literal("function_call"),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string().nullish(),
  }),
  z.looseObject({ type: z.string() }),
]);

const responsesSchema = z.object({
  status: z.string().optional(),
  output: z.array(outputItemSchema).default([]),
  incomplete_details: z.looseObject({ reason: z.string().optional() }).nullish(),
});

/** Zalo shows plain text: turn markdown links into "title (url)" and drop OpenAI tracking params. */
export function cleanCitations(text: string): string {
  const stripTracking = (url: string): string =>
    url.replace(/([?&])utm_source=openai(&|$)/, (_m, sep: string, next: string) => (next ? sep : ""));
  return text
    .replace(/\(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\)/g, (_m, title: string, url: string) => `(${title}: ${stripTracking(url)})`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, title: string, url: string) => `${title} (${stripTracking(url)})`)
    .replace(/https?:\/\/\S+/g, (url) => stripTracking(url));
}

const argsSchema = z.record(z.string(), z.unknown());

function parseArgs(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = argsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

type AttemptOutcome =
  | { readonly type: "success"; readonly response: AiResponse }
  | { readonly type: "next_model"; readonly reason: AiError["kind"] };

/**
 * Client for a codex-as-api server (OpenAI Responses API, `/v1/responses`):
 *   primary model → fallback model (if configured) → AllModelsExhaustedError.
 * 429 → cooldown model, try next. 5xx/timeout/network → retry same model ×2 with backoff, then next.
 * 400 → throw immediately. 401/403 → next model (usually means the Codex login expired).
 */
export class CodexClient implements AiClient {
  private readonly models: readonly string[];
  private readonly cooldownUntil = new Map<string, number>();
  private readonly endpoint: string;

  /** `baseUrl` overrides `CODEX_BASE_URL` (used for the embedded codex-as-api). */
  public constructor(
    private readonly config: CodexClientConfig,
    baseUrl?: string,
  ) {
    this.models = config.CODEX_FALLBACK_MODEL
      ? [config.CODEX_PRIMARY_MODEL, config.CODEX_FALLBACK_MODEL]
      : [config.CODEX_PRIMARY_MODEL];
    this.endpoint = `${(baseUrl ?? config.CODEX_BASE_URL ?? "http://127.0.0.1:18080/v1").replace(/\/+$/, "")}/responses`;
    log.info(
      {
        endpoint: this.endpoint,
        models: this.models,
        reasoningEffort: config.CODEX_REASONING_EFFORT,
        webSearch: config.CODEX_WEB_SEARCH,
      },
      "Codex client initialised",
    );
  }

  public async generate(request: AiRequest): Promise<AiResponse> {
    const exhausted: ExhaustedAttempt[] = [];

    for (const [index, model] of this.models.entries()) {
      if (index > 0) log.warn({ from: this.models[index - 1], to: model }, "Switching to fallback model");
      if ((this.cooldownUntil.get(model) ?? 0) > Date.now()) {
        exhausted.push({ model, reason: "cooldown" });
        continue;
      }
      const outcome = await this.attemptWithRetries(model, request);
      if (outcome.type === "success") return outcome.response;
      exhausted.push({ model, reason: outcome.reason });
    }

    const error = new AllModelsExhaustedError(this.models, exhausted);
    log.error({ attempts: exhausted }, error.message);
    throw error;
  }

  private async attemptWithRetries(model: string, request: AiRequest): Promise<AttemptOutcome> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const startedAt = Date.now();
        const response = await this.callModel(model, request);
        log.debug({ model, ms: Date.now() - startedAt }, "Codex call done");
        return { type: "success", response };
      } catch (raw: unknown) {
        const error = classifyAiError(raw);
        const ctx = { model, attempt: attempt + 1, err: error.message };

        switch (error.kind) {
          case "rate_limited": {
            const retryDelayMs = error instanceof RateLimitError ? error.retryDelayMs : null;
            const cooldownMs = retryDelayMs !== null && retryDelayMs > 0 ? retryDelayMs : this.config.CODEX_COOLDOWN_MS;
            this.cooldownUntil.set(model, Date.now() + cooldownMs);
            log.warn({ ...ctx, cooldownMs }, "Codex model rate limited (429), cooling down");
            return { type: "next_model", reason: error.kind };
          }
          case "transient": {
            const delay = TRANSIENT_BACKOFF_MS[attempt];
            if (delay !== undefined) {
              log.warn({ ...ctx, retryInMs: delay }, "Transient Codex error, retrying");
              await sleep(delay);
              continue;
            }
            log.warn(ctx, "Transient Codex error persisted, switching model");
            return { type: "next_model", reason: error.kind };
          }
          case "auth": {
            log.error(ctx, "Codex rejected credentials (401/403) — check the codex-as-api login");
            return { type: "next_model", reason: error.kind };
          }
          case "bad_request": {
            log.error(ctx, "Codex rejected the request (400), not retrying");
            throw error;
          }
          case "unknown":
          case "exhausted": {
            log.error(ctx, "Unexpected Codex error, switching model");
            return { type: "next_model", reason: error.kind };
          }
        }
      }
    }
  }

  private async callModel(model: string, request: AiRequest): Promise<AiResponse> {
    const webSearch = request.webSearch && this.config.CODEX_WEB_SEARCH;
    const tools: Record<string, unknown>[] = [
      ...request.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      ...(webSearch ? [{ type: "web_search" }] : []),
    ];
    const body = {
      model,
      instructions: request.systemInstruction,
      input: request.input,
      reasoning: { effort: this.config.CODEX_REASONING_EFFORT },
      // Hosted web_search only works with classic Responses (some models default to "lite").
      ...(this.config.CODEX_WEB_SEARCH ? { responses_lite: false } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    };

    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.config.CODEX_API_KEY ?? "unused"}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.config.CODEX_REQUEST_TIMEOUT_MS),
    });
    const raw = await res.text();
    if (!res.ok) throw errorFromResponse(res.status, raw, res.headers.get("retry-after"));

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new BadRequestError(`Codex returned non-JSON response: ${raw.slice(0, 200)}`);
    }
    const parsed = responsesSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestError(`Unexpected Codex response shape: ${raw.slice(0, 200)}`);

    const textParts: string[] = [];
    const calls: FunctionCallItem[] = [];
    let webSearches = 0;
    for (const item of parsed.data.output) {
      if (item.type === "message" && "content" in item && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === "output_text" && typeof part.text === "string") textParts.push(part.text);
        }
      } else if (item.type === "function_call" && "call_id" in item && typeof item.call_id === "string") {
        const call = item as { call_id: string; name: string; arguments?: string | null };
        calls.push({ type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments ?? "{}" });
      } else if (item.type === "web_search_call") {
        webSearches += 1;
      }
    }

    const text = cleanCitations(textParts.join("\n"));
    const functionCalls: AiFunctionCall[] = calls.map((call) => ({
      id: call.call_id,
      name: call.name,
      args: parseArgs(call.arguments),
    }));
    if (functionCalls.length === 0 && text.trim().length === 0) {
      const reason = parsed.data.incomplete_details?.reason ?? parsed.data.status ?? "EMPTY";
      throw new BadRequestError(`Codex returned an empty response (reason: ${reason})`);
    }

    const outputItems: InputItem[] = [
      ...(textParts.length > 0
        ? [
            {
              type: "message" as const,
              role: "assistant" as const,
              content: [{ type: "output_text" as const, text: textParts.join("\n") }],
            },
          ]
        : []),
      ...calls,
    ];
    if (webSearches > 0) log.info({ model, webSearches }, "Codex ran web search");

    return { text, functionCalls, outputItems, webSearches, model };
  }
}
