import type { FunctionDeclaration } from "@google/genai";
import { z } from "zod";
import type { JsonObject } from "../types/index.js";

export const TOOL_NAMES = {
  saveMemory: "save_memory",
  searchMemory: "search_memory",
} as const;

export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];

export const saveMemoryArgsSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  subjectUserIds: z.array(z.string().trim().min(1)).default([]),
});
export type SaveMemoryArgs = z.infer<typeof saveMemoryArgsSchema>;

export const searchMemoryArgsSchema = z.object({
  query: z.string().trim().default(""),
  userIds: z.array(z.string().trim().min(1)).default([]),
});
export type SearchMemoryArgs = z.infer<typeof searchMemoryArgsSchema>;

/** Implemented by the handler layer, bound to the current thread + sender. */
export interface ToolExecutor {
  saveMemory(args: SaveMemoryArgs): Promise<JsonObject>;
  searchMemory(args: SearchMemoryArgs): Promise<JsonObject>;
}

export const memoryToolDeclarations: readonly FunctionDeclaration[] = [
  {
    name: TOOL_NAMES.saveMemory,
    description:
      "Lưu (ghi nhớ) một thông tin khi người dùng yêu cầu bot nhớ điều gì đó. " +
      "Chỉ gọi khi người dùng rõ ràng muốn bot ghi nhớ. Thông tin được lưu riêng cho cuộc trò chuyện hiện tại.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description:
            "Nội dung cần nhớ, viết lại thành câu đầy đủ, rõ ràng, dùng TÊN người thay cho đại từ (vd: 'Nam thích ăn phở').",
        },
        subjectUserIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Danh sách user id của những người mà thông tin nói về (người gửi và/hoặc người được tag). Lấy id từ ngữ cảnh.",
        },
      },
      required: ["content", "subjectUserIds"],
    },
  },
  {
    name: TOOL_NAMES.searchMemory,
    description:
      "Tìm thông tin đã được ghi nhớ trước đó trong cuộc trò chuyện hiện tại. " +
      "Gọi khi người dùng hỏi về điều đã được nhờ nhớ, hoặc hỏi thông tin về một người.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Từ khoá / nội dung câu hỏi để tìm (vd: 'sinh nhật', 'món ăn yêu thích').",
        },
        userIds: {
          type: "array",
          items: { type: "string" },
          description:
            "User id của những người cần tra cứu thông tin (người được hỏi tới / được tag). Để trống nếu không giới hạn theo người.",
        },
      },
      required: ["query"],
    },
  },
];

export type ToolDispatchResult =
  | { readonly ok: true; readonly name: ToolName; readonly response: JsonObject }
  | { readonly ok: false; readonly name: string; readonly response: JsonObject };

/** Validates model-provided args with zod and runs the matching tool. Never throws. */
export async function dispatchToolCall(
  name: string,
  rawArgs: Record<string, unknown>,
  executor: ToolExecutor,
): Promise<ToolDispatchResult> {
  switch (name) {
    case TOOL_NAMES.saveMemory: {
      const parsed = saveMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.saveMemory(parsed.data) };
    }
    case TOOL_NAMES.searchMemory: {
      const parsed = searchMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalidArgs(name, parsed.error);
      return { ok: true, name, response: await executor.searchMemory(parsed.data) };
    }
    default:
      return { ok: false, name, response: { error: `Unknown tool: ${name}` } };
  }
}

function invalidArgs(name: string, error: z.ZodError): ToolDispatchResult {
  return { ok: false, name, response: { error: `Invalid arguments: ${z.prettifyError(error)}` } };
}
