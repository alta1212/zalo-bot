/**
 * OpenAI Responses API input items, as accepted by codex-as-api (`/v1/responses`).
 */

export interface InputTextPart {
  readonly type: "input_text";
  readonly text: string;
}

export interface InputImagePart {
  readonly type: "input_image";
  /** `data:<mime>;base64,<data>` or an https URL. */
  readonly image_url: string;
}

export interface OutputTextPart {
  readonly type: "output_text";
  readonly text: string;
}

export type UserContentPart = InputTextPart | InputImagePart;

export interface UserMessage {
  readonly type: "message";
  readonly role: "user";
  readonly content: UserContentPart[];
}

export interface AssistantMessage {
  readonly type: "message";
  readonly role: "assistant";
  readonly content: OutputTextPart[];
}

export interface FunctionCallItem {
  readonly type: "function_call";
  readonly call_id: string;
  readonly name: string;
  /** JSON-encoded arguments. */
  readonly arguments: string;
}

export interface FunctionCallOutputItem {
  readonly type: "function_call_output";
  readonly call_id: string;
  readonly output: string;
}

/** A conversation item (the system instruction is sent separately as `instructions`). */
export type InputItem = UserMessage | AssistantMessage | FunctionCallItem | FunctionCallOutputItem;

/** A function the model may call; `parameters` is a JSON Schema object. */
export interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}
