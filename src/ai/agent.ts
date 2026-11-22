import { childLogger } from "../logger/index.js";
import { toError } from "../utils/index.js";
import type { AiClient } from "./client.js";
import type { LlmMessage, ToolDeclaration } from "./messages.js";
import { dispatchToolCall, type ToolExecutor } from "./tools.js";

const log = childLogger("ai.agent");

export interface ConversationInput {
  readonly systemInstruction: string;
  readonly messages: readonly LlmMessage[];
  readonly executor: ToolExecutor;
  /** Functions offered to the model. */
  readonly tools: readonly ToolDeclaration[];
  readonly maxSteps?: number;
}

export interface ConversationResult {
  readonly text: string;
  readonly steps: number;
  readonly toolCalls: readonly string[];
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
  const messages: LlmMessage[] = [...input.messages];
  const toolCalls: string[] = [];

  for (let step = 1; step <= maxSteps; step += 1) {
    const isLastStep = step === maxSteps;
    const response = await client.generate({
      systemInstruction: input.systemInstruction,
      messages,
      // On the last step, withhold tools to force a final text answer.
      tools: isLastStep ? [] : input.tools,
    });

    if (response.functionCalls.length === 0) {
      return { text: response.text.trim(), steps: step, toolCalls, model: response.model };
    }

    messages.push(response.assistantMessage);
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
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }

  throw new Error(`Conversation did not finish within ${maxSteps} steps`);
}
