import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GenerateContentResponse,
} from "@google/genai";
import type { AppConfig } from "../config/index.js";
import { childLogger } from "../logger/index.js";
import { maskSecret, sleep } from "../utils/index.js";
import {
  AllKeysExhaustedError,
  BadRequestError,
  RateLimitError,
  classifyGeminiError,
  type AiError,
  type ExhaustedAttempt,
} from "./errors.js";
import { KeyPool, type KeyState } from "./keyPool.js";

const log = childLogger("ai");

/** Delays between retries of a transient error on the same key. */
const TRANSIENT_BACKOFF_MS: readonly number[] = [500, 1500];

export interface AiFunctionCall {
  readonly id: string | null;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface AiRequest {
  readonly systemInstruction: string;
  readonly contents: readonly Content[];
  readonly tools: readonly FunctionDeclaration[];
  readonly temperature?: number;
}

export interface AiResponse {
  readonly text: string;
  readonly functionCalls: readonly AiFunctionCall[];
  /** The model turn, to be appended to `contents` for the next function-calling step. */
  readonly modelContent: Content;
  readonly model: string;
  readonly keyMask: string;
}

export interface AiClient {
  generate(request: AiRequest): Promise<AiResponse>;
}

export type GeminiClientConfig = Pick<
  AppConfig,
  | "GEMINI_API_KEYS"
  | "GEMINI_PRIMARY_MODEL"
  | "GEMINI_FALLBACK_MODEL"
  | "GEMINI_KEY_COOLDOWN_MS"
  | "GEMINI_REQUEST_TIMEOUT_MS"
  | "GEMINI_THINKING_LEVEL"
>;

const THINKING_LEVELS: Record<GeminiClientConfig["GEMINI_THINKING_LEVEL"], ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/** `thinkingLevel` exists from Gemini 3; older models (2.x) reject it and use `thinkingBudget`. */
function supportsThinkingLevel(model: string): boolean {
  const major = /^gemini-(\d+)/.exec(model)?.[1];
  return major !== undefined && Number(major) >= 3;
}

type AttemptOutcome =
  | { readonly type: "success"; readonly response: AiResponse }
  | { readonly type: "next_key"; readonly reason: AiError["kind"] };

/**
 * Gemini client with a key pool:
 *   primary model (all usable keys, round-robin) → fallback model (same) → AllKeysExhaustedError.
 * 429 → cooldown key, try next key. 5xx/timeout/network → retry same key ×2 with backoff, then next key.
 * 400 → throw immediately. 401/403 → disable key until restart, try next key.
 */
export class GeminiClient implements AiClient {
  private readonly pool: KeyPool;
  private readonly sdkClients = new Map<string, GoogleGenAI>();
  private readonly models: readonly string[];
  private lastUsed: { model: string; key: string } | null = null;
  private readonly thinkingLevel: ThinkingLevel;

  public constructor(private readonly config: GeminiClientConfig) {
    this.pool = new KeyPool(config.GEMINI_API_KEYS, config.GEMINI_KEY_COOLDOWN_MS);
    this.models = [config.GEMINI_PRIMARY_MODEL, config.GEMINI_FALLBACK_MODEL];
    this.thinkingLevel = THINKING_LEVELS[config.GEMINI_THINKING_LEVEL];
    log.info(
      { keys: config.GEMINI_API_KEYS.map(maskSecret), models: this.models, thinkingLevel: config.GEMINI_THINKING_LEVEL },
      "Gemini key pool initialised",
    );
  }

  public async generate(request: AiRequest): Promise<AiResponse> {
    const exhausted: ExhaustedAttempt[] = [];

    for (const [modelIndex, model] of this.models.entries()) {
      if (modelIndex > 0) {
        log.warn({ from: this.models[modelIndex - 1], to: model }, "Primary model has no usable key, switching model");
      }
      const tried = new Set<string>();

      for (;;) {
        const selection = this.pool.next(model, tried);
        for (const skip of selection.skipped) {
          if (!exhausted.some((a) => a.model === model && a.keyMask === skip.keyMask)) {
            exhausted.push({ model, keyMask: skip.keyMask, reason: skip.reason });
          }
        }
        const state = selection.state;
        if (!state) break;
        tried.add(state.key);
        this.logSwitch(state);

        const outcome = await this.attemptWithRetries(state, request);
        if (outcome.type === "success") return outcome.response;
        exhausted.push({ model, keyMask: maskSecret(state.key), reason: outcome.reason });
      }
    }

    const error = new AllKeysExhaustedError(this.models, exhausted);
    log.error({ attempts: exhausted }, error.message);
    throw error;
  }

  private async attemptWithRetries(state: KeyState, request: AiRequest): Promise<AttemptOutcome> {
    const keyMask = maskSecret(state.key);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const callStartedAt = Date.now();
        const response = await this.callModel(state, request);
        log.debug({ model: state.model, key: keyMask, ms: Date.now() - callStartedAt }, "Gemini call done");
        return { type: "success", response };
      } catch (raw: unknown) {
        const error = classifyGeminiError(raw);
        const ctx = { model: state.model, key: keyMask, attempt: attempt + 1, err: error.message };

        switch (error.kind) {
          case "rate_limited": {
            const retryDelayMs = error instanceof RateLimitError ? error.retryDelayMs : null;
            const cooldownMs = this.pool.cooldown(state, retryDelayMs);
            log.warn({ ...ctx, cooldownMs }, "Gemini key rate limited (429), cooling down and switching key");
            return { type: "next_key", reason: error.kind };
          }
          case "transient": {
            const delay = TRANSIENT_BACKOFF_MS[attempt];
            if (delay !== undefined) {
              log.warn({ ...ctx, retryInMs: delay }, "Transient Gemini error, retrying same key");
              await sleep(delay);
              continue;
            }
            log.warn(ctx, "Transient Gemini error persisted, switching key");
            return { type: "next_key", reason: error.kind };
          }
          case "auth": {
            this.pool.disable(state.key);
            log.error(
              { ...ctx, activeKeys: this.pool.activeKeyCount },
              "Gemini key rejected (401/403), removed from pool until restart",
            );
            return { type: "next_key", reason: error.kind };
          }
          case "bad_request": {
            log.error(ctx, "Gemini rejected the request (400), not retrying");
            throw error;
          }
          case "unknown":
          case "exhausted": {
            log.error(ctx, "Unexpected Gemini error, switching key");
            return { type: "next_key", reason: error.kind };
          }
        }
      }
    }
  }

  private async callModel(state: KeyState, request: AiRequest): Promise<AiResponse> {
    const client = this.sdkFor(state.key);
    const response: GenerateContentResponse = await client.models.generateContent({
      model: state.model,
      contents: [...request.contents],
      config: {
        systemInstruction: request.systemInstruction,
        temperature: request.temperature ?? 0.6,
        ...(supportsThinkingLevel(state.model) ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {}),
        ...(request.tools.length > 0 ? { tools: [{ functionDeclarations: [...request.tools] }] } : {}),
      },
    });

    const candidate = response.candidates?.[0];
    const modelContent: Content = candidate?.content ?? { role: "model", parts: [] };
    if (!modelContent.role) modelContent.role = "model";

    const functionCalls: AiFunctionCall[] = (response.functionCalls ?? [])
      .filter((call): call is typeof call & { name: string } => typeof call.name === "string")
      .map((call) => ({ id: call.id ?? null, name: call.name, args: call.args ?? {} }));

    // Join text parts ourselves: `response.text` warns via console when function calls are present.
    const text = (modelContent.parts ?? [])
      .filter((part) => typeof part.text === "string" && part.thought !== true)
      .map((part) => part.text ?? "")
      .join("");
    if (functionCalls.length === 0 && text.trim().length === 0) {
      const reason = candidate?.finishReason ?? response.promptFeedback?.blockReason ?? "EMPTY";
      throw new BadRequestError(`Gemini returned an empty response (reason: ${String(reason)})`);
    }

    return { text, functionCalls, modelContent, model: state.model, keyMask: maskSecret(state.key) };
  }

  private sdkFor(key: string): GoogleGenAI {
    let client = this.sdkClients.get(key);
    if (!client) {
      client = new GoogleGenAI({
        apiKey: key,
        httpOptions: {
          timeout: this.config.GEMINI_REQUEST_TIMEOUT_MS,
          // Retries are handled by this client so that 429s rotate keys instead of waiting.
          retryOptions: { attempts: 1 },
        },
      });
      this.sdkClients.set(key, client);
    }
    return client;
  }

  private logSwitch(state: KeyState): void {
    const previous = this.lastUsed;
    if (previous && previous.model === state.model && previous.key === state.key) return;
    log.info(
      {
        model: state.model,
        key: maskSecret(state.key),
        previousModel: previous?.model ?? null,
        previousKey: previous ? maskSecret(previous.key) : null,
      },
      previous && previous.model !== state.model ? "Gemini model switched" : "Gemini key switched",
    );
    this.lastUsed = { model: state.model, key: state.key };
  }
}
