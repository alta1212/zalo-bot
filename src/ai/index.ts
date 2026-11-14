export { GeminiClient } from "./client.js";
export type { AiClient, AiRequest, AiResponse, AiFunctionCall, GeminiClientConfig } from "./client.js";
export {
  AiError,
  AllKeysExhaustedError,
  AuthError,
  BadRequestError,
  RateLimitError,
  TransientAiError,
  UnknownAiError,
  classifyGeminiError,
} from "./errors.js";
export type { AiErrorKind, ExhaustedAttempt } from "./errors.js";
export { KeyPool } from "./keyPool.js";
export type { KeyState } from "./keyPool.js";
export { runConversation } from "./agent.js";
export type { ConversationInput, ConversationResult } from "./agent.js";
export { TOOL_NAMES, MAX_SEARCH_IMAGES, memoryToolDeclarations, imageSearchToolDeclaration, dispatchToolCall } from "./tools.js";
export type { ToolExecutor, SaveMemoryArgs, SearchMemoryArgs, SearchImagesArgs, ToolName } from "./tools.js";
export { buildSystemInstruction, buildContents, formatMessageLine, MENTION_TOKEN_REGEX } from "./prompt.js";
export type { PromptContext, PromptImage, PromptLink, PromptMessage, PromptQuote } from "./prompt.js";
