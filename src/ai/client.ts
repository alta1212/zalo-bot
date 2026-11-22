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
import type { AssistantMessage, LlmMessage, ToolDeclaration } from "./messages.js";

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
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly ToolDeclaration[];
}

export interface AiResponse {
  readonly text: string;
  readonly functionCalls: readonly AiFunctionCall[];
  /** The assistant turn, to be appended to `messages` for the next function-calling step. */
  readonly assistantMessage: AssistantMessage;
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
>;

const chatResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                function: z.object({ name: z.string(), arguments: z.string().nullish() }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .min(1),
});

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
 * Client for a codex-as-api server (OpenAI-compatible Chat Completions):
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
    this.endpoint = `${(baseUrl ?? config.CODEX_BASE_URL ?? "http://127.0.0.1:18080/v1").replace(/\/+$/, "")}/chat/completions`;
    log.info(
      { endpoint: this.endpoint, models: this.models, reasoningEffort: config.CODEX_REASONING_EFFORT },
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
    const body = {
      model,
      messages: [{ role: "system", content: request.systemInstruction }, ...request.messages],
      reasoning_effort: this.config.CODEX_REASONING_EFFORT,
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              function: { name: tool.name, description: tool.description, parameters: tool.parameters },
            })),
          }
        : {}),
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
    const parsed = chatResponseSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestError(`Unexpected Codex response shape: ${raw.slice(0, 200)}`);

    const choice = parsed.data.choices[0];
    if (!choice) throw new BadRequestError("Codex returned no choices");
    const text = choice.message.content ?? "";
    const toolCalls = choice.message.tool_calls ?? [];
    const functionCalls: AiFunctionCall[] = toolCalls.map((call) => ({
      id: call.id,
      name: call.function.name,
      args: parseArgs(call.function.arguments),
    }));

    if (functionCalls.length === 0 && text.trim().length === 0) {
      throw new BadRequestError(`Codex returned an empty response (reason: ${choice.finish_reason ?? "EMPTY"})`);
    }

    const assistantMessage: AssistantMessage = {
      role: "assistant",
      content: text.length > 0 ? text : null,
      ...(toolCalls.length > 0
        ? {
            tool_calls: toolCalls.map((call) => ({
              id: call.id,
              type: "function" as const,
              function: { name: call.function.name, arguments: call.function.arguments ?? "{}" },
            })),
          }
        : {}),
    };

    return { text, functionCalls, assistantMessage, model };
  }
}
