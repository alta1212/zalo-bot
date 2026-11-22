import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";
import type { AiClient } from "./client.js";
import type { InputItem, ToolDeclaration } from "./messages.js";
import { dispatchToolCall, type ToolExecutor } from "./tools.js";

const log = childLogger("ai.agent");

export interface ConversationInput {
  readonly systemInstruction: string;
  readonly input: readonly InputItem[];
  readonly executor: ToolExecutor;
  /** Functions offered to the model. */
  readonly tools: readonly ToolDeclaration[];
  /** Offer Codex's hosted web search. */
  readonly webSearch: boolean;
  readonly maxSteps?: number;
}

export interface ConversationResult {
  readonly text: string;
  readonly steps: number;
  readonly toolCalls: readonly string[];
  readonly webSearches: number;
  readonly model: string;
}

const DEFAULT_MAX_STEPS = 5;

/**
 * Runs a function-calling loop: call model → execute tool calls → feed results back,
 * until the model returns plain text. Every model call goes through `AiClient.generate`,
 * so each step independently benefits from retry / model fallback.
 */
export async function runConversation(client: AiClient, input: ConversationInput): Promise<ConversationResult> {
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  const items: InputItem[] = [...input.input];
  const toolCalls: string[] = [];
  let webSearches = 0;

  for (let step = 1; step <= maxSteps; step += 1) {
    const isLastStep = step === maxSteps;
    const response = await client.generate({
      systemInstruction: input.systemInstruction,
      input: items,
      // On the last step, withhold tools to force a final text answer.
      tools: isLastStep ? [] : input.tools,
      webSearch: isLastStep ? false : input.webSearch,
    });
    webSearches += response.webSearches;

    if (response.functionCalls.length === 0) {
      return { text: response.text.trim(), steps: step, toolCalls, webSearches, model: response.model };
    }

    items.push(...response.outputItems);
    for (const call of response.functionCalls) {
      toolCalls.push(call.name);
      let result: Record<string, unknown>;
      try {
        const dispatched = await dispatchToolCall(call.name, call.args, input.executor);
        result = dispatched.response;
        log.info({ tool: call.name, ok: dispatched.ok, step, model: response.model }, "Tool call executed");
      } catch (error: unknown) {
        const err = toError(error);
        log.error({ err, tool: call.name, step }, "Tool execution failed");
        result = { error: "Tool execution failed, please inform the user." };
      }
      items.push({ type: "function_call_output", call_id: call.id, output: JSON.stringify(result) });
    }
  }

  throw new Error(`Conversation did not finish within ${maxSteps} steps`);
}
